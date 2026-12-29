/** 智能体工厂本地流程状态存储、一次性选择卡消费与创建防重锁（按站点、账号与工作空间隔离）。 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { stateDirectory } from '../config/state-directory.js';
import { InteractionDraftStore, fingerprint } from '../interactions/draft-store.js';
import { detectHostContext } from '../session/host-context.js';
import { CliError } from '../output/exit-codes.js';

const activeTurnSchema = z
  .object({
    mode: z.enum(['setup', 'trial']),
    conversationId: z.string().optional(),
    sentMessageId: z.string().optional(),
    preSendLastEventId: z.string().optional(),
    baselineConfigVersion: z.number().int().optional(),
  })
  .strict();

const pendingConnectorSchema = z
  .object({
    cardId: z.string().min(1),
    connectorKey: z.string().min(1),
    actionId: z.string().optional(),
    sourceBotId: z.string().optional(),
    sourceConversationId: z.string().optional(),
  })
  .strict();

const pendingChoiceItemSchema = z
  .object({
    id: z.string().min(1),
    sha256: z.string().optional(),
  })
  .strict();

const pendingLocalChoiceSchema = z
  .object({
    key: z.string().min(1),
    revision: z.string().min(1),
    targetId: z.string().optional(),
    resourceId: z.string().optional(),
    resourceVersion: z.union([z.string(), z.number()]).nullable().optional(),
    items: z.array(pendingChoiceItemSchema).optional(),
  })
  .strict();

const pendingRosterReviewSchema = z
  .object({
    groupId: z.string().min(1),
    stage: z.enum(['VERIFY_ROSTER', 'PENDING_NOTIFY']).default('PENDING_NOTIFY'),
    returnMode: z.enum(['setup', 'trial']).optional(),
    memberBotIds: z.array(z.string()),
    addedIds: z.array(z.string()).optional(),
    removedIds: z.array(z.string()).optional(),
    addedNames: z.array(z.string()),
    removedNames: z.array(z.string()),
    conversationId: z.string().optional(),
    sentMessageId: z.string().optional(),
    preSendLastEventId: z.string().optional(),
  })
  .strict();

const pendingKbUploadSchema = z
  .object({
    targetId: z.string().min(1),
    libraryId: z.string().min(1),
    operationKey: z.string().optional(),
    createdNewLibrary: z.boolean().optional(),
    boundFiles: z.array(z.string()),
  })
  .strict();

const instanceSyncIntentSchema = z
  .object({
    policy: z.enum(['ENSURE_READY', 'READY_ONLY', 'SKIP']),
    targetId: z.string().min(1),
    originAction: z.string().min(1),
    explicitInstall: z.boolean().optional(),
  })
  .strict();

const flowRecordSchema = z
  .object({
    flowId: z.string().min(1),
    flowRevision: z.number().int().nonnegative().default(0),
    endpoint: z.string().min(1),
    userCode: z.string().min(1),
    workspaceId: z.string().nullable().optional(),
    targetKind: z.enum(['factory', 'bot', 'group']),
    targetId: z.string().optional(),
    mode: z.enum(['setup', 'trial']),
    setupConversationId: z.string().optional(),
    trialConversationId: z.string().optional(),
    activeTurn: activeTurnSchema.optional(),
    pendingQuestionId: z.string().optional(),
    pendingQuestionRevision: z.string().optional(),
    pendingQuestionSourceBotId: z.string().optional(),
    pendingQuestionSourceConversationId: z.string().optional(),
    pendingConnector: pendingConnectorSchema.optional(),
    pendingLocalChoice: pendingLocalChoiceSchema.optional(),
    pendingLocalChoiceKey: z.string().optional(),
    pendingLocalChoiceRevision: z.string().optional(),
    pendingRosterReview: pendingRosterReviewSchema.optional(),
    pendingKbUpload: pendingKbUploadSchema.optional(),
    instanceSyncIntent: instanceSyncIntentSchema.optional(),
    updatedAt: z.string(),
  })
  .strict();

export type PersistedBotFlow = z.infer<typeof flowRecordSchema>;
export type PendingLocalChoiceState = z.infer<typeof pendingLocalChoiceSchema>;
export type PendingRosterReviewState = z.infer<typeof pendingRosterReviewSchema>;
export type PendingKbUploadState = z.infer<typeof pendingKbUploadSchema>;
export type PersistedActiveTurn = z.infer<typeof activeTurnSchema>;
export type PersistedInstanceSyncIntent = z.infer<typeof instanceSyncIntentSchema>;

export type CreationOpeningPhase = 'NOT_SENT' | 'SENDING' | 'ACCEPTED' | 'COMPLETED';

const creationLockSchema = z
  .object({
    revision: z.string().uuid(),
    requestId: z.string().min(1),
    kind: z.enum(['bot', 'group']),
    name: z.string().min(1),
    workspaceId: z.string().nullable().optional(),
    requestedAt: z.string(),
    writeDispatched: z.boolean().default(false),
    state: z.enum(['CREATING', 'CREATE_UNKNOWN', 'RESOLVED', 'ABORTED_BEFORE_WRITE']),
    createdTargetId: z.string().optional(),
    openingPhase: z.enum(['NOT_SENT', 'SENDING', 'ACCEPTED', 'COMPLETED']).default('NOT_SENT'),
    openingConversationId: z.string().optional(),
    openingMessageId: z.string().optional(),
    openingPreSendEventId: z.string().optional(),
  })
  .strict();

const targetOpeningClaimSchema = z
  .object({
    targetId: z.string().min(1),
    phase: z.enum(['NOT_SENT', 'SENDING', 'ACCEPTED', 'COMPLETED']),
    claimId: z.string().optional(),
    claimPid: z.number().int().optional(),
    claimedAt: z.string().optional(),
    conversationId: z.string().optional(),
    messageId: z.string().optional(),
    preSendEventId: z.string().optional(),
    updatedAt: z.string(),
  })
  .strict();

export type CreationLockRecord = z.infer<typeof creationLockSchema>;
export type TargetOpeningClaimRecord = z.infer<typeof targetOpeningClaimSchema>;

const inProcessQueues = new Map<string, Promise<void>>();

async function withInProcessQueue<T>(queueKey: string, run: () => Promise<T>): Promise<T> {
  const prev = inProcessQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  inProcessQueues.set(queueKey, chained);
  await prev;
  try {
    return await run();
  } finally {
    release();
    if (inProcessQueues.get(queueKey) === chained) {
      inProcessQueues.delete(queueKey);
    }
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** @author xiuyu.yi */
export class BotFlowStore {
  private readonly store: InteractionDraftStore;
  private readonly creationStore: InteractionDraftStore;
  private readonly rootDir: string;
  private readonly scopeId: string;

  constructor(
    readonly endpoint: string,
    readonly userCode: string,
    readonly hostKey: string,
    root = stateDirectory('factory'),
  ) {
    const scope = fingerprint([endpoint, userCode]);
    this.rootDir = root;
    this.scopeId = scope;
    this.store = new InteractionDraftStore(scope, root);
    this.creationStore = new InteractionDraftStore(`${scope}:creation`, root);
  }

  private runStoreLocked<T>(storageKey: string, fn: () => Promise<T>): Promise<T> {
    return withInProcessQueue(`${this.rootDir}:${this.scopeId}:flow:${storageKey}`, () =>
      this.store.locked(storageKey, fn),
    );
  }

  private runCreationLocked<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    return withInProcessQueue(`${this.rootDir}:${this.scopeId}:creation:${lockKey}`, () =>
      this.creationStore.locked(lockKey, fn),
    );
  }

  static async connect(endpoint: string, userCode: string): Promise<BotFlowStore> {
    const host = await detectHostContext();
    const hostKey = host ? `${host.host}:${host.conversationId}` : 'cli:shared';
    return new BotFlowStore(endpoint, userCode, hostKey);
  }

  newFlowId(): string {
    return `bflow_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }

  async loadFlow(flowId: string): Promise<PersistedBotFlow | undefined> {
    const raw = await this.store.read(`flow:${flowId}`);
    if (raw === undefined) return undefined;
    const parsed = flowRecordSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CliError('PROTOCOL_ERROR', `流程恢复记录 ${flowId} 已损坏或格式不兼容，请重新指定目标打开`);
    }
    if (parsed.data.endpoint !== this.endpoint || parsed.data.userCode !== this.userCode) {
      throw new CliError('AUTH_REQUIRED', '当前账号或站点与该流程归属不一致，请重新选择要操作的智能体或小队');
    }
    return parsed.data;
  }

  async saveFlow(
    flow: Omit<PersistedBotFlow, 'endpoint' | 'userCode' | 'updatedAt' | 'flowRevision'>,
    options: { expectedFlowRevision?: number } = {},
  ): Promise<PersistedBotFlow> {
    const storageKey = `flow:${flow.flowId}`;
    return this.runStoreLocked(storageKey, async () => {
      const existingRaw = await this.store.read(storageKey);
      const existingParsed = existingRaw !== undefined ? flowRecordSchema.safeParse(existingRaw) : undefined;
      const currentRevision = existingParsed?.success ? existingParsed.data.flowRevision : undefined;
      if (
        options.expectedFlowRevision !== undefined &&
        currentRevision !== undefined &&
        currentRevision > options.expectedFlowRevision
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '当前流程已被较新的并发步骤推进，已拦截旧状态回退覆盖，请重新读取最新回执后继续',
          {
            flowId: flow.flowId,
            expectedFlowRevision: options.expectedFlowRevision,
            currentFlowRevision: currentRevision,
          },
        );
      }
      const nextRevision = (currentRevision ?? 0) + 1;
      const record: PersistedBotFlow = {
        ...flow,
        flowRevision: nextRevision,
        endpoint: this.endpoint,
        userCode: this.userCode,
        updatedAt: new Date().toISOString(),
      };
      await this.store.write(storageKey, record);
      return record;
    });
  }

  /**
   * 原子校验并一次性消费本地选择卡（用于插件开关、成员名册、知识库选库/解绑、记忆删除、定时任务选择与模板公开）。
   * 返回已消费的卡片快照及递增后的最新 flow 记录，供后续保存衔接 expectedFlowRevision。
   */
  async consumeLocalChoice(options: {
    flowId: string;
    expectedKeyPrefix: string;
    expectedTargetId?: string;
    providedRevision?: string;
  }): Promise<{ card: PendingLocalChoiceState; updatedFlow: PersistedBotFlow }> {
    if (!options.providedRevision) {
      throw new CliError(
        'STALE_INTERACTION',
        '提交选择项必须携带出卡时的 input.revision，请先打开最新选择面板获取修订号',
        { expectedKeyPrefix: options.expectedKeyPrefix },
      );
    }
    const storageKey = `flow:${options.flowId}`;
    return this.runStoreLocked(storageKey, async () => {
      const raw = await this.store.read(storageKey);
      const parsed = raw !== undefined ? flowRecordSchema.safeParse(raw) : undefined;
      if (!parsed?.success) {
        throw new CliError('STALE_INTERACTION', '未找到对应的待确认选择卡状态，请重新打开操作面板后再提交', {
          flowId: options.flowId,
          expectedKeyPrefix: options.expectedKeyPrefix,
        });
      }
      const card = parsed.data.pendingLocalChoice;
      if (
        !card ||
        !card.key.startsWith(options.expectedKeyPrefix) ||
        (options.expectedTargetId && card.targetId && card.targetId !== options.expectedTargetId) ||
        card.revision !== options.providedRevision
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '当前选择卡已过期、已被消费或属于其他对象，请刷新最新面板后重新确认',
          {
            flowId: options.flowId,
            expectedKeyPrefix: options.expectedKeyPrefix,
            providedRevision: options.providedRevision,
            expectedRevision: card?.revision ?? null,
          },
        );
      }
      const updatedFlow: PersistedBotFlow = {
        ...parsed.data,
        flowRevision: parsed.data.flowRevision + 1,
        pendingLocalChoice: undefined,
        pendingLocalChoiceKey: undefined,
        pendingLocalChoiceRevision: undefined,
        updatedAt: new Date().toISOString(),
      };
      await this.store.write(storageKey, updatedFlow);
      return { card, updatedFlow };
    });
  }

  /**
   * 按站点 + 账号 + 工作空间 + 稳定请求标识防重，并与 uxa-center 服务端 (userId, orgId, requestId) 唯一幂等契约协同：
   * - 不使用同名+时间窗启发式猜测，彻底避免同期同名对象误认领；
   * - 若前次创建中断处于 CREATE_UNKNOWN（或超过活跃窗口的残留 CREATING），复用完全相同的原 requestId 交由服务端精确幂等恢复或落库；
   * - 若已 RESOLVED 且显式重放同一 requestId，直接返回已持久化的目标 ID 及开场阶段（NOT_SENT / ACCEPTED / COMPLETED），既不重发开场也不漏发开场。
   */
  async beginCreation(
    kind: 'bot' | 'group',
    name: string,
    options: {
      workspaceId?: string | null;
      explicitRequestId?: string;
    } = {},
  ): Promise<{
    lockKey: string;
    revision: string;
    requestId: string;
    alreadyCreatedTargetId?: string;
    openingPhase: CreationOpeningPhase;
    openingConversationId?: string;
    openingMessageId?: string;
    openingPreSendEventId?: string;
  }> {
    const trimmedName = name.trim();
    const wsScope = options.workspaceId ? String(options.workspaceId) : 'default';
    const identityToken = options.explicitRequestId
      ? `req:${options.explicitRequestId.trim()}`
      : `name:${trimmedName}`;
    const lockKey = `${wsScope}:${kind}:${identityToken}`;

    return this.runCreationLocked(lockKey, async () => {
      const existingRaw = await this.creationStore.read(lockKey);
      let reusableRequestId: string | undefined;
      let inheritedOpening: {
        openingPhase: CreationOpeningPhase;
        openingConversationId?: string;
        openingMessageId?: string;
        openingPreSendEventId?: string;
      } = { openingPhase: 'NOT_SENT' };

      if (existingRaw !== undefined) {
        const existing = creationLockSchema.safeParse(existingRaw);
        if (existing.success) {
          const rec = existing.data;
          if (
            rec.state === 'RESOLVED' &&
            options.explicitRequestId &&
            rec.requestId === options.explicitRequestId &&
            rec.createdTargetId
          ) {
            return {
              lockKey,
              revision: rec.revision,
              requestId: rec.requestId,
              alreadyCreatedTargetId: rec.createdTargetId,
              openingPhase: rec.openingPhase,
              ...(rec.openingConversationId ? { openingConversationId: rec.openingConversationId } : {}),
              ...(rec.openingMessageId ? { openingMessageId: rec.openingMessageId } : {}),
              ...(rec.openingPreSendEventId ? { openingPreSendEventId: rec.openingPreSendEventId } : {}),
            };
          }

          if (rec.state === 'CREATING' || rec.state === 'CREATE_UNKNOWN') {
            const ageMs = Date.now() - Date.parse(rec.requestedAt);
            const activelyCreating =
              rec.state === 'CREATING' &&
              !options.explicitRequestId &&
              Number.isFinite(ageMs) &&
              ageMs < 15_000;
            if (activelyCreating) {
              throw new CliError(
                'OUTCOME_UNKNOWN',
                `上一次创建「${rec.name}」仍在处理中，请稍候或执行 superun-ai factory list 核对，勿并发重复创建`,
                {
                  retryable: false,
                  requestId: rec.requestId,
                  ...(rec.createdTargetId ? { targetId: rec.createdTargetId } : {}),
                },
              );
            }
            // 复用原 requestId：uxa-center 按 (userId, orgId, requestId) 精确幂等返回原对象或首次创建，绝不会误认领其他同名对象
            reusableRequestId = rec.requestId;
            inheritedOpening = {
              openingPhase: rec.openingPhase,
              ...(rec.openingConversationId ? { openingConversationId: rec.openingConversationId } : {}),
              ...(rec.openingMessageId ? { openingMessageId: rec.openingMessageId } : {}),
              ...(rec.openingPreSendEventId ? { openingPreSendEventId: rec.openingPreSendEventId } : {}),
            };
          } else if (rec.state === 'ABORTED_BEFORE_WRITE' && !options.explicitRequestId) {
            reusableRequestId = rec.requestId;
          }
        }
      }

      const revision = randomUUID();
      const requestId =
        options.explicitRequestId?.trim() || reusableRequestId || `cli_${randomUUID().replace(/-/g, '')}`;
      await this.creationStore.write(lockKey, {
        revision,
        requestId,
        kind,
        name: trimmedName,
        workspaceId: options.workspaceId ?? null,
        requestedAt: new Date().toISOString(),
        writeDispatched: false,
        state: 'CREATING',
        ...inheritedOpening,
      });
      return {
        lockKey,
        revision,
        requestId,
        ...inheritedOpening,
      };
    });
  }

  async markCreationWriteDispatched(lockKey: string, revision: string): Promise<void> {
    await this.runCreationLocked(lockKey, async () => {
      const existingRaw = await this.creationStore.read(lockKey);
      const existing = creationLockSchema.safeParse(existingRaw);
      if (!existing.success || existing.data.revision !== revision) return;
      await this.creationStore.write(lockKey, {
        ...existing.data,
        writeDispatched: true,
      });
    });
  }

  async finishCreation(
    lockKey: string,
    revision: string,
    state: 'CREATE_UNKNOWN' | 'RESOLVED',
    createdTargetId?: string,
  ): Promise<void> {
    await this.runCreationLocked(lockKey, async () => {
      const existingRaw = await this.creationStore.read(lockKey);
      const existing = creationLockSchema.safeParse(existingRaw);
      if (!existing.success) return;
      if (existing.data.revision !== revision) {
        // 若另一条携带同一 requestId 的并发请求推进了 revision，仍允许回填已确认的 RESOLVED targetId，绝不回退为 CREATE_UNKNOWN
        if (state === 'RESOLVED' && createdTargetId && !existing.data.createdTargetId) {
          await this.creationStore.write(lockKey, {
            ...existing.data,
            state: 'RESOLVED',
            createdTargetId,
          });
        }
        return;
      }
      await this.creationStore.write(lockKey, {
        ...existing.data,
        state,
        ...(createdTargetId ? { createdTargetId } : {}),
      });
    });
  }

  async updateCreationOpeningState(
    lockKey: string,
    _revision: string,
    update: {
      openingPhase: CreationOpeningPhase;
      openingConversationId?: string;
      openingMessageId?: string;
      openingPreSendEventId?: string;
    },
  ): Promise<void> {
    await this.runCreationLocked(lockKey, async () => {
      const existingRaw = await this.creationStore.read(lockKey);
      const existing = creationLockSchema.safeParse(existingRaw);
      if (!existing.success) return;
      const phaseRank: Record<CreationOpeningPhase, number> = {
        NOT_SENT: 0,
        SENDING: 1,
        ACCEPTED: 2,
        COMPLETED: 3,
      };
      if (phaseRank[update.openingPhase] < phaseRank[existing.data.openingPhase]) return;
      await this.creationStore.write(lockKey, {
        ...existing.data,
        openingPhase: update.openingPhase,
        ...(update.openingConversationId ? { openingConversationId: update.openingConversationId } : {}),
        ...(update.openingMessageId ? { openingMessageId: update.openingMessageId } : {}),
        ...(update.openingPreSendEventId ? { openingPreSendEventId: update.openingPreSendEventId } : {}),
      });
    });
  }

  /**
   * 按实际创建出的 targetId 独占抢占首轮开场指令发送权：
   * 即使多条并发请求通过相同 explicitRequestId 从 Center 拿到同一个 targetId，也只有唯一一个调用方获得 CLAIMED 发送权；
   * 其余并发调用方只会看到 IN_FLIGHT / ACCEPTED / COMPLETED 并进入等待或快照恢复，绝不发送第二次开场。
   */
  async claimTargetOpening(
    targetId: string,
    seed?: {
      phase?: CreationOpeningPhase;
      conversationId?: string;
      messageId?: string;
      preSendEventId?: string;
    },
  ): Promise<
    | { role: 'CLAIMED'; claimId: string }
    | {
        role: 'IN_FLIGHT' | 'ACCEPTED' | 'COMPLETED';
        conversationId?: string;
        messageId?: string;
        preSendEventId?: string;
      }
  > {
    const key = `opening:${targetId}`;
    return this.runCreationLocked(key, async () => {
      const raw = await this.creationStore.read(key);
      const parsed = raw !== undefined ? targetOpeningClaimSchema.safeParse(raw) : undefined;
      const existing = parsed?.success ? parsed.data : undefined;

      const effectivePhase = existing?.phase ?? seed?.phase ?? 'NOT_SENT';
      const convId = existing?.conversationId ?? seed?.conversationId;
      const msgId = existing?.messageId ?? seed?.messageId;
      const preId = existing?.preSendEventId ?? seed?.preSendEventId;

      if (effectivePhase === 'COMPLETED') {
        return {
          role: 'COMPLETED',
          ...(convId ? { conversationId: convId } : {}),
          ...(msgId ? { messageId: msgId } : {}),
          ...(preId ? { preSendEventId: preId } : {}),
        };
      }
      if (effectivePhase === 'ACCEPTED') {
        return {
          role: 'ACCEPTED',
          ...(convId ? { conversationId: convId } : {}),
          ...(msgId ? { messageId: msgId } : {}),
          ...(preId ? { preSendEventId: preId } : {}),
        };
      }
      if (effectivePhase === 'SENDING' && existing?.claimedAt) {
        const ageMs = Date.now() - Date.parse(existing.claimedAt);
        if (isPidAlive(existing.claimPid) && Number.isFinite(ageMs) && ageMs < 30_000) {
          return {
            role: 'IN_FLIGHT',
            ...(convId ? { conversationId: convId } : {}),
            ...(msgId ? { messageId: msgId } : {}),
            ...(preId ? { preSendEventId: preId } : {}),
          };
        }
      }

      const claimId = randomUUID();
      const now = new Date().toISOString();
      const record: TargetOpeningClaimRecord = {
        targetId,
        phase: 'SENDING',
        claimId,
        claimPid: process.pid,
        claimedAt: now,
        ...(convId ? { conversationId: convId } : {}),
        ...(msgId ? { messageId: msgId } : {}),
        ...(preId ? { preSendEventId: preId } : {}),
        updatedAt: now,
      };
      await this.creationStore.write(key, record);
      return { role: 'CLAIMED', claimId };
    });
  }

  async readTargetOpening(targetId: string): Promise<TargetOpeningClaimRecord | undefined> {
    const raw = await this.creationStore.read(`opening:${targetId}`);
    if (raw === undefined) return undefined;
    const parsed = targetOpeningClaimSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  async advanceTargetOpening(
    targetId: string,
    claimId: string | undefined,
    update: {
      phase: 'ACCEPTED' | 'COMPLETED';
      conversationId?: string;
      messageId?: string;
      preSendEventId?: string;
    },
  ): Promise<void> {
    const key = `opening:${targetId}`;
    await this.runCreationLocked(key, async () => {
      const raw = await this.creationStore.read(key);
      const parsed = raw !== undefined ? targetOpeningClaimSchema.safeParse(raw) : undefined;
      const existing = parsed?.success ? parsed.data : undefined;
      if (existing?.phase === 'COMPLETED') return;
      if (
        claimId &&
        existing?.claimId &&
        existing.claimId !== claimId &&
        existing.phase === 'ACCEPTED' &&
        update.phase === 'ACCEPTED'
      ) {
        return;
      }
      const next: TargetOpeningClaimRecord = {
        targetId,
        phase: update.phase,
        ...((claimId ?? existing?.claimId) ? { claimId: claimId ?? existing?.claimId } : {}),
        ...((update.conversationId ?? existing?.conversationId)
          ? { conversationId: update.conversationId ?? existing?.conversationId }
          : {}),
        ...((update.messageId ?? existing?.messageId)
          ? { messageId: update.messageId ?? existing?.messageId }
          : {}),
        ...((update.preSendEventId ?? existing?.preSendEventId)
          ? { preSendEventId: update.preSendEventId ?? existing?.preSendEventId }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      await this.creationStore.write(key, next);
    });
  }

  async releaseTargetOpeningBeforeSend(targetId: string, claimId: string): Promise<void> {
    const key = `opening:${targetId}`;
    await this.runCreationLocked(key, async () => {
      const raw = await this.creationStore.read(key);
      const parsed = raw !== undefined ? targetOpeningClaimSchema.safeParse(raw) : undefined;
      if (!parsed?.success) return;
      if (parsed.data.claimId !== claimId || parsed.data.phase !== 'SENDING') return;
      await this.creationStore.write(key, {
        targetId,
        phase: 'NOT_SENT',
        updatedAt: new Date().toISOString(),
      });
    });
  }

  /** 仅在写请求尚未发出，或服务端已明确返回确定性拒绝（如 400/401/403 参数或鉴权错误）时释放锁。 */
  async abortCreationDeterministic(lockKey: string, revision: string): Promise<void> {
    await this.runCreationLocked(lockKey, async () => {
      const existingRaw = await this.creationStore.read(lockKey);
      const existing = creationLockSchema.safeParse(existingRaw);
      if (!existing.success || existing.data.revision !== revision) return;
      await this.creationStore.write(lockKey, {
        ...existing.data,
        state: 'ABORTED_BEFORE_WRITE',
      });
    });
  }
}
