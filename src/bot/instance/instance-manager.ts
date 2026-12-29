/** 实例 Skill 资格评估、外部 MCP 按需开通等待、网关匿名复验与单文件纯 SKILL.md 原子落盘管理器。 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  isValidHostedMcpUrl,
  type BotExternalMcpStatus,
  type BotManagementApi,
} from '../../api/bot-management-api.js';
import { stateDirectory } from '../../config/state-directory.js';
import { creditCode } from '../../conversation/insufficient-credits.js';
import { InteractionDraftStore, fingerprint } from '../../interactions/draft-store.js';
import { CliError } from '../../output/exit-codes.js';
import type { BotActionId, BotFlowReceipt, BotVerificationOutcome, InstanceSyncHint } from '../contracts.js';
import type { PersistedBotFlow } from '../flow-store.js';
import type { BotTargetAdapter, LoadedFactoryTarget } from '../target-adapter.js';
import { resolveInstanceHost } from './host-path.js';
import {
  INSTANCE_TEMPLATE_VERSION,
  buildArchiveFileName,
  buildBotSkillId,
  bumpQoderSkillVersion,
  hasProxyEnv,
  isValidSkillId,
  packSkillZipArchive,
  projectInstanceTarget,
  renderInstanceSkillFiles,
  supportsNodeEnvProxy,
  validateInstanceConnectorName,
  type InstanceCliAuthMode,
  type InstanceSkillChannel,
  type InstanceSkillScenario,
} from './skill-renderer.js';

export type ProvisionPolicy = 'ENSURE_READY' | 'READY_ONLY' | 'SKIP';

const ENSURE_READY_ACTIONS = new Set<BotActionId>([
  'target.create',
  'setup.send',
  'config.patch',
  'group.members',
  'kb.upload_and_bind',
  'kb.unbind',
  'routine.save',
  'routine.toggle',
  'routine.delete',
  'skill.upload',
]);

/** 续接或中间辅助动作：一律仅继承同目标已记录的意图，缺失可信来源时一律 SKIP，绝不凭 mode 升级为 ENSURE_READY。 */
const INHERIT_INTENT_ACTIONS = new Set<BotActionId>([
  'question.answer',
  'connector.authorize',
  'connector.confirm',
  'turn.wait',
]);

const NON_SYNC_ACTIONS = new Set<BotActionId>([
  'factory.home',
  'target.list',
  'target.archive',
  'trial.start',
  'trial.send',
  'trial.reset',
  'setup.switch',
  'turn.stop',
  'capability.menu',
  'kb.list',
  'routine.list',
  'skill.download',
  'skill.inspect',
  'memory.list',
  'memory.delete',
  'memory.undo',
  'desktop.inspect',
  'files.list',
  'files.download',
  'template.publish',
  'usage.query',
]);

const ACTION_REQUIRED_OUTCOMES: Partial<Record<BotActionId, ReadonlySet<BotVerificationOutcome>>> = {
  'config.patch': new Set<BotVerificationOutcome>(['CONFIG_SAVED']),
  'group.members': new Set<BotVerificationOutcome>(['MEMBERS_UPDATED']),
  'kb.upload_and_bind': new Set<BotVerificationOutcome>(['KB_BOUND_AND_INDEXING', 'CONFIG_SAVED']),
  'kb.unbind': new Set<BotVerificationOutcome>(['KB_BOUND_AND_INDEXING', 'CONFIG_SAVED']),
  'routine.save': new Set<BotVerificationOutcome>(['ROUTINE_VERIFIED']),
  'routine.toggle': new Set<BotVerificationOutcome>(['ROUTINE_VERIFIED']),
  'routine.delete': new Set<BotVerificationOutcome>(['ROUTINE_VERIFIED']),
  'skill.upload': new Set<BotVerificationOutcome>(['SKILL_SAVED']),
};

const bindingRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.number().int().nonnegative().default(1),
    hostKey: z.string().min(1),
    host: z.enum(['workbuddy', 'qoder', 'doubao']),
    deliveryKind: z.enum(['directory', 'export_zip']).default('directory'),
    targetKind: z.enum(['bot', 'group']),
    targetId: z.string().min(1),
    effectiveBotId: z.string().min(1),
    skillId: z.string().min(1),
    displayName: z.string().min(1),
    mcpUrl: z.string().min(1),
    version: z.string().min(1),
    profileFingerprint: z.string().min(1),
    templateVersion: z.string().min(1),
    channel: z.enum(['cli', 'mcp']).default('cli'),
    authMode: z.enum(['--browser', '--managed']).optional(),
    connectorName: z.string().optional(),
    installedDir: z.string().optional(),
    files: z.record(z.string(), z.string()).optional(),
    archivePath: z.string().optional(),
    archiveSha256: z.string().optional(),
    stage: z.string().optional(),
    positioning: z.string().optional(),
    scenarios: z.array(z.object({ request: z.string(), output: z.string() }).strict()).optional(),
    updatedAt: z.string().min(1),
  })
  .strict();

export type InstanceBindingRecord = z.infer<typeof bindingRecordSchema>;

const resolvedHostSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('directory'),
      host: z.enum(['workbuddy', 'qoder', 'doubao']),
      hostKey: z.string().min(1),
      skillsDir: z.string().min(1),
      backupBaseDir: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('export_zip'),
      host: z.literal('doubao'),
      hostKey: z.string().min(1),
      exportDir: z.string().min(1),
    })
    .strict(),
]);

const instanceProfileSchema = z
  .object({
    displayName: z.string().min(1),
    kind: z.enum(['bot', 'group']),
    description: z.string().optional(),
    workInstructions: z.string().optional(),
    availableSkills: z.array(
      z.object({ name: z.string(), description: z.string() }).partial({ description: true }).strict(),
    ),
    members: z
      .array(z.object({ name: z.string(), description: z.string() }).partial({ description: true }).strict())
      .optional(),
  })
  .strict();

export type InstanceSyncStatus =
  | 'INSTALLED'
  | 'UPDATED'
  | 'UNCHANGED'
  | 'WAITING_MCP'
  | 'WAITING_MANAGED_OAUTH'
  | 'EXPORT_READY'
  | 'LOCAL_CONFLICT'
  | 'STALE_PROFILE'
  | 'MCP_UNAVAILABLE'
  | 'MCP_FAILED';

export type InstanceSyncResult = {
  status: InstanceSyncStatus;
  syncToken: string;
  displayName: string;
  skillId?: string;
  archivePath?: string;
  channel?: InstanceSkillChannel;
  stage?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
  fileVerified?: boolean;
  discovery?: 'UNVERIFIED';
  enabled?: 'UNVERIFIED';
  templateVersion: string;
  authorizationStarted: false;
  message: string;
};

const syncDraftSchema = z
  .object({
    schemaVersion: z.literal(1),
    syncToken: z.string().min(1),
    hostEntry: z.string().min(1),
    endpoint: z.string().min(1),
    userCode: z.string().min(1),
    targetKind: z.enum(['bot', 'group']),
    targetId: z.string().min(1),
    effectiveBotId: z.string().min(1),
    isGroupLeader: z.boolean(),
    provisionPolicy: z.enum(['ENSURE_READY', 'READY_ONLY']),
    operation: z.enum(['INSTALL', 'UPDATE']),
    host: resolvedHostSchema,
    profile: instanceProfileSchema,
    profileFingerprint: z.string().min(1),
    baseBindingRevision: z.number().int().nonnegative().default(0),
    existingSkillId: z.string().optional(),
    channel: z.enum(['cli', 'mcp']).optional(),
    authMode: z.enum(['--browser', '--managed']).optional(),
    connectorName: z.string().optional(),
    positioning: z.string().optional(),
    scenarios: z.array(z.object({ request: z.string(), output: z.string() }).strict()).optional(),
    mcpTriggered: z.boolean().default(false),
    mcpRetryTriggered: z.boolean().default(false),
    completedResult: z.custom<InstanceSyncResult>().optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

type PersistedSyncDraft = z.infer<typeof syncDraftSchema>;

const inProcessInstanceQueues = new Map<string, Promise<void>>();

async function withInProcessInstanceQueue<T>(queueKey: string, run: () => Promise<T>): Promise<T> {
  const prev = inProcessInstanceQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  inProcessInstanceQueues.set(queueKey, chained);
  await prev;
  try {
    return await run();
  } finally {
    release();
    if (inProcessInstanceQueues.get(queueKey) === chained) {
      inProcessInstanceQueues.delete(queueKey);
    }
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type DiskDirectorySnapshot =
  { state: 'ABSENT' } | { state: 'ABNORMAL' } | { state: 'DIRECTORY'; hashes: Record<string, string> };

async function inspectSkillDirectory(rootDir: string): Promise<DiskDirectorySnapshot> {
  try {
    const stat = await lstat(rootDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { state: 'ABNORMAL' };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'ABSENT' };
    }
    throw err;
  }
  const hashes: Record<string, string> = {};
  async function walk(current: string, prefix: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      const entryStat = await lstat(full);
      if (entryStat.isSymbolicLink()) {
        hashes[rel] = 'SYMLINK_ENTRY';
      } else if (entryStat.isDirectory()) {
        await walk(full, rel);
      } else if (entryStat.isFile()) {
        hashes[rel] = sha256Bytes(await readFile(full));
      } else {
        hashes[rel] = 'NON_REGULAR_FILE';
      }
    }
  }
  await walk(rootDir, '');
  return { state: 'DIRECTORY', hashes };
}

async function verifyArchiveHash(
  archivePath: string | undefined,
  expectedSha256: string | undefined,
): Promise<boolean> {
  if (!archivePath || !expectedSha256) return false;
  try {
    const info = await lstat(archivePath);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    const bytes = await readFile(archivePath);
    return sha256Bytes(bytes) === expectedSha256;
  } catch {
    return false;
  }
}

function sameFileHashes(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

async function moveOrCopyDirectory(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
  try {
    await rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    const siblingTemp = `${dest}.tmp-${randomUUID().slice(0, 8)}`;
    await cp(src, siblingTemp, { recursive: true, force: true });
    await rename(siblingTemp, dest);
    await rm(src, { recursive: true, force: true });
  }
}

/**
 * 根据本次动作与已有同目标流程意图推导同步策略：
 * - 显式写入动作（配置类须确认已产生有效写入 outcome 或挂起待办）返回 ENSURE_READY；
 * - target.open 默认 READY_ONLY（internalRefresh=true 为 SKIP，installSkill=true 为 ENSURE_READY）；
 * - 续接动作（question.answer / connector.authorize / connector.confirm / turn.wait）严格继承同目标历史意图，无历史意图时一律 SKIP。
 */
export function resolveActionSyncPolicy(options: {
  action: BotActionId;
  mode: 'setup' | 'trial';
  params?: Record<string, unknown>;
  outcome?: BotVerificationOutcome;
  hasPendingWrite?: boolean;
  existingIntent?: {
    policy: ProvisionPolicy;
    targetId: string;
    originAction: string;
    explicitInstall?: boolean;
  };
  targetId?: string;
}): { policy: ProvisionPolicy; originAction: string; explicitInstall?: boolean } | undefined {
  const { action, params, outcome, hasPendingWrite, existingIntent, targetId } = options;
  if (NON_SYNC_ACTIONS.has(action)) return undefined;

  const inheritOrSkip = () => {
    if (existingIntent && (!targetId || existingIntent.targetId === targetId)) {
      return {
        policy: existingIntent.policy,
        originAction: existingIntent.originAction,
        ...(existingIntent.explicitInstall ? { explicitInstall: true } : {}),
      };
    }
    return { policy: 'SKIP' as const, originAction: action };
  };

  if (ENSURE_READY_ACTIONS.has(action)) {
    const requiredOutcomes = ACTION_REQUIRED_OUTCOMES[action];
    if (requiredOutcomes) {
      const confirmedWrite = Boolean((outcome && requiredOutcomes.has(outcome)) || hasPendingWrite);
      if (!confirmedWrite) {
        return inheritOrSkip();
      }
    }
    return { policy: 'ENSURE_READY', originAction: action };
  }

  if (action === 'target.open') {
    if (params?.internalRefresh === true) {
      return { policy: 'SKIP', originAction: 'target.open' };
    }
    if (params?.installSkill === true) {
      return { policy: 'ENSURE_READY', originAction: 'target.open', explicitInstall: true };
    }
    return { policy: 'READY_ONLY', originAction: 'target.open' };
  }

  if (INHERIT_INTENT_ACTIONS.has(action)) {
    return inheritOrSkip();
  }

  return undefined;
}

function isReceiptConfirmedReady(
  action: BotActionId,
  receipt: BotFlowReceipt,
  flow: PersistedBotFlow | undefined,
): boolean {
  if (action === 'connector.authorize') return false;
  if (receipt.state !== 'COMPLETED' || Boolean(receipt.error)) return false;
  if (receipt.digest?.phase !== 'ready' || receipt.digest.backgroundTaskRunning !== false) {
    return false;
  }
  if (!receipt.target.id || (receipt.target.kind !== 'bot' && receipt.target.kind !== 'group')) {
    return false;
  }
  if (
    flow?.activeTurn ||
    flow?.pendingQuestionId ||
    flow?.pendingConnector ||
    flow?.pendingLocalChoice ||
    flow?.pendingRosterReview ||
    flow?.pendingKbUpload
  ) {
    return false;
  }

  const outcome = receipt.verification?.outcome;
  const requiredOutcomes = ACTION_REQUIRED_OUTCOMES[action];
  if (requiredOutcomes && (!outcome || !requiredOutcomes.has(outcome))) {
    return false;
  }
  if (outcome === 'CONNECTOR_PENDING') return false;
  if (outcome === 'QUERY_RESULT' && action !== 'target.open') return false;

  const evidence = receipt.verification?.evidence ?? {};
  if (
    evidence.cancelled === true ||
    evidence.connected === false ||
    evidence.rosterReviewCompleted === false ||
    evidence.configReadbackVerified === false
  ) {
    return false;
  }
  if (receipt.actions.some((a) => a.presetInput?.params?.resumeRosterReview === true)) {
    return false;
  }
  return true;
}

async function withTimeoutAndSignal<T>(
  promiseFactory: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outerSignal: AbortSignal,
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const combined = AbortSignal.any([timeout.signal, outerSignal]);
  try {
    return await promiseFactory(combined);
  } finally {
    clearTimeout(timer);
  }
}

export class FactoryInstanceManager {
  private readonly store: InteractionDraftStore;
  private readonly scopeId: string;

  constructor(
    readonly endpoint: string,
    readonly userCode: string,
    private readonly root = join(stateDirectory('factory'), 'instances'),
  ) {
    this.scopeId = fingerprint([endpoint, userCode]);
    this.store = new InteractionDraftStore(this.scopeId, root);
  }

  private runLocked<T>(
    key: string,
    fn: () => Promise<T>,
    options: { deadline?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const waitDeadline = options.deadline ?? Date.now() + 15_000;
    return withInProcessInstanceQueue(`${this.root}:${this.scopeId}:${key}`, async () => {
      for (;;) {
        try {
          return await this.store.locked(key, fn);
        } catch (err) {
          const isLockBusy = err instanceof CliError && err.code === 'LOCAL_STATE_LOCKED';
          if (!isLockBusy || options.signal?.aborted || waitDeadline - Date.now() <= 250) {
            throw err;
          }
          try {
            await delay(250, undefined, { signal: options.signal });
          } catch {
            throw new CliError('INTERRUPTED', '等待本地同步锁释放时已中断');
          }
        }
      }
    });
  }

  private bindingKey(hostKey: string, targetKind: 'bot' | 'group', targetId: string): string {
    return `binding:${hostKey}:${targetKind}:${targetId}`;
  }

  private syncKey(syncToken: string): string {
    return `sync:${syncToken}`;
  }

  async readBinding(
    hostKey: string,
    targetKind: 'bot' | 'group',
    targetId: string,
  ): Promise<InstanceBindingRecord | undefined> {
    const raw = await this.store.read(this.bindingKey(hostKey, targetKind, targetId));
    if (raw === undefined) return undefined;
    const parsed = bindingRecordSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  async queryLocalStatus(options: {
    hostEntry?: string;
    targetId?: string;
    syncToken?: string;
  }): Promise<Record<string, unknown>> {
    if (options.syncToken) {
      const raw = await this.store.read(this.syncKey(options.syncToken));
      const draft = raw !== undefined ? syncDraftSchema.safeParse(raw) : undefined;
      if (!draft?.success) {
        return { found: false, syncToken: options.syncToken };
      }
      return {
        found: true,
        syncToken: draft.data.syncToken,
        operation: draft.data.operation,
        displayName: draft.data.profile.displayName,
        host: draft.data.host.host,
        deliveryKind: draft.data.host.kind,
        completedResult: draft.data.completedResult ?? null,
      };
    }

    const host = await resolveInstanceHost(options.hostEntry);
    if (!host) {
      return { hostResolved: false };
    }
    if (!options.targetId) {
      return { hostResolved: true, host: host.host, deliveryKind: host.kind };
    }
    const kind: 'bot' | 'group' = options.targetId.startsWith('grp_') ? 'group' : 'bot';
    const binding = await this.readBinding(host.hostKey, kind, options.targetId);
    if (!binding) {
      return { hostResolved: true, host: host.host, installed: false };
    }
    if (host.kind === 'export_zip') {
      const archiveIntact = await verifyArchiveHash(binding.archivePath, binding.archiveSha256);
      return {
        hostResolved: true,
        host: host.host,
        deliveryKind: 'export_zip',
        installed: false,
        exported: archiveIntact,
        intact: archiveIntact,
        skillId: binding.skillId,
        displayName: binding.displayName,
        channel: binding.channel,
        archivePath: archiveIntact ? (binding.archivePath ?? null) : null,
        updatedAt: binding.updatedAt,
      };
    }
    const dirSnap = binding.installedDir
      ? await inspectSkillDirectory(binding.installedDir)
      : ({ state: 'ABSENT' } as const);
    const intact = dirSnap.state === 'DIRECTORY' && sameFileHashes(dirSnap.hashes, binding.files);
    return {
      hostResolved: true,
      host: host.host,
      deliveryKind: 'directory',
      installed: dirSnap.state === 'DIRECTORY',
      intact,
      skillId: binding.skillId,
      displayName: binding.displayName,
      channel: binding.channel,
      version: binding.version,
      updatedAt: binding.updatedAt,
    };
  }

  /**
   * 在 `factory step` 完成后评估是否需要安装或增量更新当前宿主的专属实例 Skill。
   * 仅当传入 `--host-entry` 时启用；不满足策略或完成条件时零 I/O 直接跳过。
   */
  async evaluateAfterStep(options: {
    hostEntry: string;
    action: BotActionId;
    explicitInstallRequested?: boolean;
    receipt: BotFlowReceipt;
    savedFlow: PersistedBotFlow | undefined;
    loadedTarget: LoadedFactoryTarget | undefined;
    resolvedPolicy: ProvisionPolicy | undefined;
    management: BotManagementApi;
  }): Promise<InstanceSyncHint> {
    if (
      !options.resolvedPolicy ||
      options.resolvedPolicy === 'SKIP' ||
      !options.loadedTarget ||
      !isReceiptConfirmedReady(options.action, options.receipt, options.savedFlow)
    ) {
      return { action: 'NONE', reason: 'NOT_ELIGIBLE' };
    }

    const host = await resolveInstanceHost(options.hostEntry);
    if (!host) {
      return { action: 'NONE', reason: 'HOST_UNSUPPORTED' };
    }

    const target = options.loadedTarget;
    const projected = projectInstanceTarget(target);
    const existing = await this.readBinding(host.hostKey, target.kind, target.targetId);

    let operation: 'INSTALL' | 'UPDATE' = 'INSTALL';
    if (host.kind === 'directory') {
      const candidateSkillId =
        existing?.skillId ?? buildBotSkillId(projected.effectiveBotId, projected.profile.displayName);
      const targetDir = existing?.installedDir ?? join(host.skillsDir, candidateSkillId);
      const diskSnap = await inspectSkillDirectory(targetDir);
      if (diskSnap.state === 'ABNORMAL') {
        return {
          action: 'NONE',
          reason: 'LOCAL_CONFLICT',
          skillId: candidateSkillId,
        };
      }
      if (diskSnap.state === 'DIRECTORY') {
        if (!existing || !sameFileHashes(diskSnap.hashes, existing.files)) {
          return {
            action: 'NONE',
            reason: 'LOCAL_CONFLICT',
            skillId: candidateSkillId,
          };
        }
        const unchanged =
          existing.effectiveBotId === projected.effectiveBotId &&
          existing.profileFingerprint === projected.profileFingerprint &&
          existing.templateVersion === INSTANCE_TEMPLATE_VERSION;
        if (unchanged && !options.explicitInstallRequested) {
          return {
            action: 'NONE',
            reason: 'UNCHANGED',
            skillId: existing.skillId,
          };
        }
        operation = 'UPDATE';
      }
    } else if (existing && existing.deliveryKind === 'export_zip') {
      const archiveIntact = await verifyArchiveHash(existing.archivePath, existing.archiveSha256);
      if (archiveIntact) {
        const unchanged =
          existing.effectiveBotId === projected.effectiveBotId &&
          existing.profileFingerprint === projected.profileFingerprint &&
          existing.templateVersion === INSTANCE_TEMPLATE_VERSION;
        if (unchanged && !options.explicitInstallRequested) {
          return {
            action: 'NONE',
            reason: 'UNCHANGED',
            skillId: existing.skillId,
          };
        }
        operation = 'UPDATE';
      }
    }

    // READY_ONLY（普通打开目标）：无论安装还是增量更新，仅当外部 MCP 当前已是 READY 时才自动同步，绝不静默开通或阻塞等待
    if (options.resolvedPolicy === 'READY_ONLY') {
      const status = await options.management.queryBotExternalMcpStatus(projected.effectiveBotId, {
        timeoutMs: 8_000,
      });
      if (status.state !== 'READY') {
        return {
          action: 'NONE',
          reason: 'MCP_NOT_ENABLED_ON_OPEN',
        };
      }
    }

    const syncToken = `inst_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const now = new Date().toISOString();
    const draft: PersistedSyncDraft = {
      schemaVersion: 1,
      syncToken,
      hostEntry: options.hostEntry,
      endpoint: this.endpoint,
      userCode: this.userCode,
      targetKind: target.kind,
      targetId: target.targetId,
      effectiveBotId: projected.effectiveBotId,
      isGroupLeader: projected.isGroupLeader,
      provisionPolicy: options.resolvedPolicy,
      operation,
      host,
      profile: projected.profile,
      profileFingerprint: projected.profileFingerprint,
      baseBindingRevision: existing?.revision ?? 0,
      ...(existing?.skillId ? { existingSkillId: existing.skillId } : {}),
      ...(existing?.positioning !== undefined ? { positioning: existing.positioning } : {}),
      ...(existing?.scenarios !== undefined ? { scenarios: existing.scenarios } : {}),
      mcpTriggered: false,
      mcpRetryTriggered: false,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.write(this.syncKey(syncToken), draft);
    return {
      action: 'SYNC_REQUIRED',
      operation,
      syncToken,
      deliveryKind: host.kind,
      explicitInstall: Boolean(options.explicitInstallRequested),
      targetBinding: {
        botId: projected.effectiveBotId,
        mcpPath: `/bot-runtime/mcp/bots/${projected.effectiveBotId}`,
      },
      profile: projected.profile,
    };
  }

  /** 执行 `factory instance sync`：同一令牌串行消费 → 按需开通/轮询外部 MCP → 匿名复验网关 → 锁内二次指纹校验与单文件 SKILL.md 原子落盘。 */
  async syncInstance(options: {
    syncToken: string;
    positioning?: string;
    scenarios?: InstanceSkillScenario[];
    channel?: InstanceSkillChannel;
    authMode?: InstanceCliAuthMode;
    connectorName?: string;
    waitTimeoutSeconds?: number;
    management: BotManagementApi;
    adapter: BotTargetAdapter;
    signal: AbortSignal;
  }): Promise<InstanceSyncResult> {
    const draftKey = this.syncKey(options.syncToken);
    const outerBudgetMs = Math.max(5_000, Math.min(300_000, (options.waitTimeoutSeconds ?? 45) * 1000));
    const outerDeadline = Date.now() + outerBudgetMs;
    try {
      return await this.runLocked(
        draftKey,
        async () => {
          const rawDraft = await this.store.read(draftKey);
          const parsedDraft = rawDraft !== undefined ? syncDraftSchema.safeParse(rawDraft) : undefined;
          if (!parsedDraft?.success) {
            throw new CliError(
              'INVALID_ARGUMENT',
              '同步令牌无效或已过期，请先执行对应智能体操作获取最新 instanceSync.syncToken',
            );
          }

          let draft = parsedDraft.data;
          if (draft.endpoint !== this.endpoint || draft.userCode !== this.userCode) {
            throw new CliError('AUTH_REQUIRED', '当前账号与实例同步令牌归属不一致');
          }
          if (draft.completedResult) {
            return draft.completedResult;
          }

          const channel = options.channel ?? draft.channel;
          if (!channel) {
            throw new CliError(
              'INVALID_ARGUMENT',
              '首次执行 instance sync 必须先在宿主核实可用接入通道，并显式传入 channel（"cli" 或 "mcp"）',
            );
          }
          let authMode: InstanceCliAuthMode | undefined;
          let connectorName: string | undefined;
          if (channel === 'cli') {
            if (options.connectorName !== undefined) {
              throw new CliError(
                'INVALID_ARGUMENT',
                '选择 CLI 通道（channel="cli"）时不得传入 connectorName',
              );
            }
            authMode = options.authMode ?? draft.authMode;
            if (!authMode) {
              throw new CliError(
                'INVALID_ARGUMENT',
                '选择 CLI 通道（channel="cli"）时必须显式传入已核实的 authMode（"--browser" 或 "--managed"）',
              );
            }
          } else {
            if (options.authMode !== undefined) {
              throw new CliError(
                'INVALID_ARGUMENT',
                '选择 MCP 连接器通道（channel="mcp"）时不得传入 authMode',
              );
            }
            const validatedConnector = validateInstanceConnectorName(
              options.connectorName ?? draft.connectorName ?? '',
            );
            if (!validatedConnector) {
              throw new CliError(
                'INVALID_ARGUMENT',
                '选择 MCP 连接器通道（channel="mcp"）时必须原样传入有效的 connectorName（不含首尾空白、换行、控制字符、反引号或 URL）',
              );
            }
            connectorName = validatedConnector;
          }

          const rawPositioning = options.positioning ?? draft.positioning;
          const scenarios = options.scenarios ?? draft.scenarios;
          if (rawPositioning === undefined || scenarios === undefined) {
            throw new CliError(
              'INVALID_ARGUMENT',
              '首次执行 instance sync 必须提供提炼后的 positioning（一句话业务定位；用途尚不明确仅支持点名时可传空字符串 ""）与 scenarios（业务场景数组；仅支持点名时可传空数组 []）',
            );
          }
          const positioning = rawPositioning.trim();

          draft = {
            ...draft,
            channel,
            authMode: channel === 'cli' ? authMode : undefined,
            connectorName: channel === 'mcp' ? connectorName : undefined,
            positioning,
            scenarios,
            updatedAt: new Date().toISOString(),
          };
          await this.store.write(draftKey, draft);

          const deadline = outerDeadline;
          const remainingTimeoutMs = (capMs = 15_000) => {
            const left = deadline - Date.now();
            if (left <= 0 || options.signal.aborted) {
              throw new CliError('INTERRUPTED', '本地等待预算已耗尽，远端任务不受影响');
            }
            return Math.max(1_500, Math.min(capMs, left));
          };

          // 0. 开通计费实例前先预检宿主入口与本地目录冲突状态，避免宿主入口已失效仍先触发远端实例开通
          const preHost = await resolveInstanceHost(draft.hostEntry);
          if (!preHost || preHost.kind !== draft.host.kind || preHost.hostKey !== draft.host.hostKey) {
            throw new CliError(
              'PROTOCOL_ERROR',
              '宿主准备入口路径已失效或归属变化，已取消本次外部接入开通与同步',
            );
          }
          const preExisting = await this.readBinding(preHost.hostKey, draft.targetKind, draft.targetId);
          if (preHost.kind === 'directory') {
            const candidateSkillId =
              preExisting?.skillId ??
              draft.existingSkillId ??
              buildBotSkillId(draft.effectiveBotId, draft.profile.displayName);
            const preTargetDir = preExisting?.installedDir ?? join(preHost.skillsDir, candidateSkillId);
            const preSnap = await inspectSkillDirectory(preTargetDir);
            if (
              preSnap.state === 'ABNORMAL' ||
              (preSnap.state === 'DIRECTORY' &&
                (!preExisting || !sameFileHashes(preSnap.hashes, preExisting.files)))
            ) {
              return {
                status: 'LOCAL_CONFLICT',
                syncToken: draft.syncToken,
                displayName: draft.profile.displayName,
                skillId: candidateSkillId,
                templateVersion: INSTANCE_TEMPLATE_VERSION,
                authorizationStarted: false,
                message: `检测到本地技能目录 ${candidateSkillId} 存在手工修改或其他来源文件，已取消开通并保留原文件`,
              };
            }
          } else if (
            preExisting &&
            preExisting.deliveryKind === 'export_zip' &&
            preExisting.effectiveBotId === draft.effectiveBotId &&
            preExisting.profileFingerprint === draft.profileFingerprint &&
            preExisting.templateVersion === INSTANCE_TEMPLATE_VERSION &&
            preExisting.channel === channel &&
            (channel !== 'cli' || preExisting.authMode === authMode) &&
            (channel !== 'mcp' || preExisting.connectorName === connectorName) &&
            preExisting.archivePath &&
            (await verifyArchiveHash(preExisting.archivePath, preExisting.archiveSha256))
          ) {
            const reusedManagedPending = preExisting.stage === 'MANAGED_OAUTH';
            const reusedExport: InstanceSyncResult = {
              status: 'EXPORT_READY',
              syncToken: draft.syncToken,
              displayName: draft.profile.displayName,
              skillId: preExisting.skillId,
              archivePath: preExisting.archivePath,
              channel,
              ...(reusedManagedPending ? { stage: 'MANAGED_OAUTH' } : {}),
              fileVerified: true,
              templateVersion: INSTANCE_TEMPLATE_VERSION,
              authorizationStarted: false,
              message: reusedManagedPending
                ? `已复用当前最新技能压缩包：${preExisting.archivePath}（基础接入服务已就绪，云端公网授权回调仍在准备中，请稍候片刻再在云端调用）`
                : `已复用当前最新技能压缩包：${preExisting.archivePath}`,
            };
            await this.store.write(draftKey, {
              ...draft,
              completedResult: reusedExport,
              updatedAt: new Date().toISOString(),
            });
            return reusedExport;
          }

          // 1. 回读远端目标配置（受剩余超时与取消信号约束），防止旧令牌操作已变更配置
          const preTarget = await withTimeoutAndSignal(
            (sig) => options.adapter.loadTarget(draft.targetId, { signal: sig }),
            remainingTimeoutMs(12_000),
            options.signal,
          );
          const preProjected = projectInstanceTarget(preTarget);
          if (
            preProjected.effectiveBotId !== draft.effectiveBotId ||
            preProjected.profileFingerprint !== draft.profileFingerprint
          ) {
            return {
              status: 'STALE_PROFILE',
              syncToken: draft.syncToken,
              displayName: preProjected.profile.displayName,
              templateVersion: INSTANCE_TEMPLATE_VERSION,
              authorizationStarted: false,
              message: '智能体配置已发生变化，请按最新回执重新同步实例技能',
            };
          }

          // 2. 推进外部 MCP 状态机至 READY
          const mcpOutcome = await this.ensureExternalMcpReady({
            draft,
            draftKey,
            deadline,
            remainingTimeoutMs,
            management: options.management,
            signal: options.signal,
          });
          draft = mcpOutcome.draft;
          if (mcpOutcome.earlyResult) {
            return mcpOutcome.earlyResult;
          }
          const mcpStatus = mcpOutcome.readyStatus!;
          const mcpUrl = mcpStatus.mcpUrl!;

          // 3. 免登录匿名核验 Gateway 公开受保护资源元数据
          await this.verifyPublicGatewayMetadata(
            draft.effectiveBotId,
            mcpUrl,
            remainingTimeoutMs(10_000),
            options.signal,
          );

          // 4. 在目标安装锁内二次复核宿主入口归属与远端最新指纹，杜绝跨进程旧配置回退覆盖新配置
          const bindingLockKey = this.bindingKey(draft.host.hostKey, draft.targetKind, draft.targetId);
          return this.runLocked(
            bindingLockKey,
            async () => {
              const liveHost = await resolveInstanceHost(draft.hostEntry);
              if (!liveHost || liveHost.kind !== draft.host.kind || liveHost.hostKey !== draft.host.hostKey) {
                throw new CliError(
                  'PROTOCOL_ERROR',
                  '宿主准备入口路径状态已变化，请重新执行工厂动作后再同步',
                );
              }

              const finalTarget = await withTimeoutAndSignal(
                (sig) => options.adapter.loadTarget(draft.targetId, { signal: sig }),
                remainingTimeoutMs(10_000),
                options.signal,
              );
              const finalProjected = projectInstanceTarget(finalTarget);
              const existing = await this.readBinding(liveHost.hostKey, draft.targetKind, draft.targetId);
              if (
                finalProjected.effectiveBotId !== draft.effectiveBotId ||
                finalProjected.profileFingerprint !== draft.profileFingerprint
              ) {
                return {
                  status: 'STALE_PROFILE',
                  syncToken: draft.syncToken,
                  displayName: finalProjected.profile.displayName,
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: '同步期间智能体已有更新的配置生效，已放弃旧快照覆盖',
                };
              }

              // 若另一条同步任务在本草稿创建后已提交更新的绑定：同指纹且同通道/同模式则复用结果；指纹或通道/授权模式已变则判为过期草稿，严禁覆盖新绑定
              const newerBindingCommitted = Boolean(
                existing &&
                (existing.revision > draft.baseBindingRevision || existing.updatedAt > draft.createdAt),
              );
              if (newerBindingCommitted && existing) {
                const sameChannelAndProfile =
                  existing.effectiveBotId === draft.effectiveBotId &&
                  existing.profileFingerprint === draft.profileFingerprint &&
                  existing.templateVersion === INSTANCE_TEMPLATE_VERSION &&
                  existing.channel === channel &&
                  (channel !== 'cli' || existing.authMode === authMode) &&
                  (channel !== 'mcp' || existing.connectorName === connectorName);
                if (!sameChannelAndProfile) {
                  return {
                    status: 'STALE_PROFILE',
                    syncToken: draft.syncToken,
                    displayName: finalProjected.profile.displayName,
                    templateVersion: INSTANCE_TEMPLATE_VERSION,
                    authorizationStarted: false,
                    message: '同步期间该智能体的本地技能绑定或接入通道已由更新的任务修改，已放弃旧快照覆盖',
                  };
                }
                if (liveHost.kind === 'export_zip' && existing.archivePath) {
                  if (await verifyArchiveHash(existing.archivePath, existing.archiveSha256)) {
                    const concurrentManaged = existing.stage === 'MANAGED_OAUTH';
                    const concurrentExport: InstanceSyncResult = {
                      status: 'EXPORT_READY',
                      syncToken: draft.syncToken,
                      displayName: existing.displayName,
                      skillId: existing.skillId,
                      archivePath: existing.archivePath,
                      channel: existing.channel,
                      ...(concurrentManaged ? { stage: 'MANAGED_OAUTH' } : {}),
                      fileVerified: true,
                      templateVersion: INSTANCE_TEMPLATE_VERSION,
                      authorizationStarted: false,
                      message: concurrentManaged
                        ? `已生成可导入技能包：${existing.archivePath}（基础接入服务已就绪，云端公网授权回调仍在准备中）`
                        : `已生成可导入技能包：${existing.archivePath}`,
                    };
                    await this.store.write(draftKey, {
                      ...draft,
                      completedResult: concurrentExport,
                      updatedAt: new Date().toISOString(),
                    });
                    return concurrentExport;
                  }
                } else if (liveHost.kind === 'directory' && existing.installedDir) {
                  const snap = await inspectSkillDirectory(existing.installedDir);
                  if (snap.state === 'DIRECTORY' && sameFileHashes(snap.hashes, existing.files)) {
                    const concurrentDone: InstanceSyncResult = {
                      status: 'UNCHANGED',
                      syncToken: draft.syncToken,
                      displayName: existing.displayName,
                      skillId: existing.skillId,
                      channel: existing.channel,
                      fileVerified: true,
                      discovery: 'UNVERIFIED',
                      enabled: 'UNVERIFIED',
                      templateVersion: INSTANCE_TEMPLATE_VERSION,
                      authorizationStarted: false,
                      message: `「${existing.displayName}」本地技能已由最新同步更新，无需重复写入`,
                    };
                    await this.store.write(draftKey, {
                      ...draft,
                      completedResult: concurrentDone,
                      updatedAt: new Date().toISOString(),
                    });
                    return concurrentDone;
                  }
                }
              }

              const skillId =
                existing?.skillId ??
                draft.existingSkillId ??
                buildBotSkillId(draft.effectiveBotId, draft.profile.displayName);
              if (!isValidSkillId(skillId)) {
                throw new CliError('PROTOCOL_ERROR', `无效的技能目录名称：${skillId}`);
              }

              const nextRevision = (existing?.revision ?? 0) + 1;
              const renderAtVersion = (ver: string) =>
                renderInstanceSkillFiles({
                  host: liveHost.host,
                  skillId,
                  botId: draft.effectiveBotId,
                  displayName: draft.profile.displayName,
                  mcpUrl,
                  version: ver,
                  positioning,
                  scenarios,
                  channel,
                  authMode,
                  connectorName,
                  endpoint: this.endpoint,
                });
              const managedOAuthPending = mcpStatus.stage === 'MANAGED_OAUTH';

              if (liveHost.kind === 'export_zip') {
                const nextVersion = '1.0.0';
                const files = renderAtVersion(nextVersion);
                const archiveName = buildArchiveFileName(
                  draft.profile.displayName,
                  skillId,
                  '-doubao-skill.zip',
                );
                const zipBytes = packSkillZipArchive(skillId, files);
                const expectedZipHash = sha256Bytes(zipBytes);
                await mkdir(liveHost.exportDir, { recursive: true, mode: 0o700 });
                const archivePath = resolve(liveHost.exportDir, archiveName);
                const tempArchivePath = `${archivePath}.tmp-${randomUUID().slice(0, 8)}`;
                await writeFile(tempArchivePath, zipBytes, { mode: 0o644 });
                await rename(tempArchivePath, archivePath);
                const verifyBytes = await readFile(archivePath);
                if (sha256Bytes(verifyBytes) !== expectedZipHash) {
                  throw new CliError('PROTOCOL_ERROR', '导出的技能压缩包回读校验不一致');
                }

                const exportBinding: InstanceBindingRecord = {
                  schemaVersion: 1,
                  revision: nextRevision,
                  hostKey: liveHost.hostKey,
                  host: liveHost.host,
                  deliveryKind: 'export_zip',
                  targetKind: draft.targetKind,
                  targetId: draft.targetId,
                  effectiveBotId: draft.effectiveBotId,
                  skillId,
                  displayName: draft.profile.displayName,
                  mcpUrl,
                  version: nextVersion,
                  profileFingerprint: draft.profileFingerprint,
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  channel,
                  ...(channel === 'cli' ? { authMode } : {}),
                  ...(connectorName ? { connectorName } : {}),
                  archivePath,
                  archiveSha256: expectedZipHash,
                  ...(managedOAuthPending ? { stage: 'MANAGED_OAUTH' } : {}),
                  positioning,
                  scenarios,
                  updatedAt: new Date().toISOString(),
                };
                await this.store.write(bindingLockKey, exportBinding);

                const exportResult: InstanceSyncResult = {
                  status: 'EXPORT_READY',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  skillId,
                  archivePath,
                  channel,
                  ...(managedOAuthPending ? { stage: 'MANAGED_OAUTH' } : {}),
                  fileVerified: true,
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: managedOAuthPending
                    ? `已生成可导入技能包：${archivePath}（基础接入服务已就绪，云端公网授权回调仍在准备中，请稍候片刻再在云端调用）`
                    : `当前云端环境无持久化本地个人技能目录，已生成可导入技能包：${archivePath}`,
                };
                await this.store.write(draftKey, {
                  ...draft,
                  completedResult: exportResult,
                  updatedAt: new Date().toISOString(),
                });
                return exportResult;
              }

              await mkdir(liveHost.skillsDir, { recursive: true, mode: 0o755 });
              const skillsDirStat = await lstat(liveHost.skillsDir);
              if (!skillsDirStat.isDirectory() || skillsDirStat.isSymbolicLink()) {
                return {
                  status: 'LOCAL_CONFLICT',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  skillId,
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: '个人技能根目录为符号链接或非标准目录，已停止写入',
                };
              }
              const realSkillsDir = await realpath(liveHost.skillsDir);
              const targetDir = join(realSkillsDir, skillId);
              if (dirname(targetDir) !== realSkillsDir) {
                throw new CliError('PROTOCOL_ERROR', '目标技能目录超出当前客户端个人技能目录边界');
              }

              const diskSnap = await inspectSkillDirectory(targetDir);
              if (diskSnap.state === 'ABNORMAL') {
                return {
                  status: 'LOCAL_CONFLICT',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  skillId,
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: `个人技能目录中已存在非普通目录项 ${skillId}，已保留未覆盖`,
                };
              }

              const currentDiskHashes = diskSnap.state === 'DIRECTORY' ? diskSnap.hashes : undefined;
              if (currentDiskHashes) {
                if (!existing || !sameFileHashes(currentDiskHashes, existing.files)) {
                  return {
                    status: 'LOCAL_CONFLICT',
                    syncToken: draft.syncToken,
                    displayName: draft.profile.displayName,
                    skillId,
                    templateVersion: INSTANCE_TEMPLATE_VERSION,
                    authorizationStarted: false,
                    message: existing
                      ? `检测到本地技能目录 ${skillId} 存在手工修改，已保留原文件未覆盖`
                      : `个人技能目录中已存在无绑定记录的同名目录 ${skillId}，已保留原文件未覆盖`,
                  };
                }
              }

              // 先用原版本号渲染比对：若通道、授权模式、定位与场景渲染出的文件内容未变，则直接复用原版本返回 UNCHANGED，绝不空升 Qoder 版本号
              if (currentDiskHashes && existing) {
                const candidateSameVerFiles = renderAtVersion(existing.version);
                const candidateSameVerHashes: Record<string, string> = {};
                for (const [rel, content] of Object.entries(candidateSameVerFiles)) {
                  candidateSameVerHashes[rel] = sha256Text(content);
                }
                if (sameFileHashes(currentDiskHashes, candidateSameVerHashes)) {
                  const refreshedBinding: InstanceBindingRecord = {
                    ...existing,
                    revision: nextRevision,
                    deliveryKind: 'directory',
                    effectiveBotId: draft.effectiveBotId,
                    displayName: draft.profile.displayName,
                    mcpUrl,
                    profileFingerprint: draft.profileFingerprint,
                    templateVersion: INSTANCE_TEMPLATE_VERSION,
                    channel,
                    authMode: channel === 'cli' ? authMode : undefined,
                    connectorName: channel === 'mcp' ? connectorName : undefined,
                    installedDir: targetDir,
                    files: candidateSameVerHashes,
                    positioning,
                    scenarios,
                    updatedAt: new Date().toISOString(),
                  };
                  await this.store.write(bindingLockKey, refreshedBinding);

                  const unchangedResult: InstanceSyncResult = {
                    status: 'UNCHANGED',
                    syncToken: draft.syncToken,
                    displayName: draft.profile.displayName,
                    skillId,
                    channel,
                    fileVerified: true,
                    discovery: 'UNVERIFIED',
                    enabled: 'UNVERIFIED',
                    templateVersion: INSTANCE_TEMPLATE_VERSION,
                    authorizationStarted: false,
                    message: `「${draft.profile.displayName}」本地技能已是最新，无需重复写入`,
                  };
                  await this.store.write(draftKey, {
                    ...draft,
                    completedResult: unchangedResult,
                    updatedAt: new Date().toISOString(),
                  });
                  return unchangedResult;
                }
              }

              const nextVersion =
                liveHost.host === 'qoder'
                  ? existing
                    ? bumpQoderSkillVersion(existing.version)
                    : '1.0.0'
                  : '1.0.0';
              const files = renderAtVersion(nextVersion);
              const expectedHashes: Record<string, string> = {};
              for (const [rel, content] of Object.entries(files)) {
                expectedHashes[rel] = sha256Text(content);
              }

              await mkdir(liveHost.backupBaseDir, { recursive: true, mode: 0o700 });
              const stagingRoot = join(liveHost.backupBaseDir, `.staging-${randomUUID()}`);
              const stagedSkillDir = join(stagingRoot, skillId);
              const backupDir = currentDiskHashes
                ? join(liveHost.backupBaseDir, `${skillId}-backup-${Date.now()}-${randomUUID().slice(0, 8)}`)
                : undefined;

              const bindingRecord: InstanceBindingRecord = {
                schemaVersion: 1,
                revision: nextRevision,
                hostKey: liveHost.hostKey,
                host: liveHost.host,
                deliveryKind: 'directory',
                targetKind: draft.targetKind,
                targetId: draft.targetId,
                effectiveBotId: draft.effectiveBotId,
                skillId,
                displayName: draft.profile.displayName,
                mcpUrl,
                version: nextVersion,
                profileFingerprint: draft.profileFingerprint,
                templateVersion: INSTANCE_TEMPLATE_VERSION,
                channel,
                ...(channel === 'cli' ? { authMode } : {}),
                ...(connectorName ? { connectorName } : {}),
                installedDir: targetDir,
                files: expectedHashes,
                positioning,
                scenarios,
                updatedAt: new Date().toISOString(),
              };

              let movedOldToBackup = false;
              let installedNew = false;
              try {
                for (const [rel, content] of Object.entries(files)) {
                  const full = join(stagedSkillDir, rel);
                  await mkdir(dirname(full), { recursive: true, mode: 0o755 });
                  await writeFile(full, content, { encoding: 'utf8', mode: 0o644 });
                }

                if (currentDiskHashes && backupDir) {
                  await moveOrCopyDirectory(targetDir, backupDir);
                  movedOldToBackup = true;
                }
                await moveOrCopyDirectory(stagedSkillDir, targetDir);
                installedNew = true;

                const verifiedSnap = await inspectSkillDirectory(targetDir);
                if (
                  verifiedSnap.state !== 'DIRECTORY' ||
                  !sameFileHashes(verifiedSnap.hashes, expectedHashes)
                ) {
                  throw new CliError('PROTOCOL_ERROR', '本地实例技能落盘回读校验不一致');
                }

                await this.store.write(bindingLockKey, bindingRecord);
              } catch (err) {
                if (installedNew) {
                  await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
                }
                if (movedOldToBackup && backupDir) {
                  await moveOrCopyDirectory(backupDir, targetDir).catch(() => undefined);
                }
                if (existing) {
                  await this.store.write(bindingLockKey, existing).catch(() => undefined);
                }
                throw err;
              } finally {
                await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
              }

              const finalStatus: InstanceSyncStatus = managedOAuthPending
                ? 'WAITING_MANAGED_OAUTH'
                : currentDiskHashes
                  ? 'UPDATED'
                  : 'INSTALLED';
              const result: InstanceSyncResult = {
                status: finalStatus,
                syncToken: draft.syncToken,
                displayName: draft.profile.displayName,
                skillId,
                channel,
                ...(managedOAuthPending ? { stage: 'MANAGED_OAUTH' } : {}),
                fileVerified: true,
                discovery: 'UNVERIFIED',
                enabled: 'UNVERIFIED',
                templateVersion: INSTANCE_TEMPLATE_VERSION,
                authorizationStarted: false,
                message: managedOAuthPending
                  ? `已安装「${draft.profile.displayName}」技能（基础服务已就绪，云端公网授权回调仍在准备中；本机环境可直接在新对话使用，纯云端环境请稍候片刻再调用）`
                  : currentDiskHashes
                    ? `已同步更新「${draft.profile.displayName}」在当前客户端的专属技能`
                    : `已将「${draft.profile.displayName}」自动安装到当前客户端的个人技能，新开对话即可直接使用`,
              };
              await this.store.write(draftKey, {
                ...draft,
                completedResult: result,
                updatedAt: new Date().toISOString(),
              });
              return result;
            },
            { deadline, signal: options.signal },
          );
        },
        { deadline: outerDeadline, signal: options.signal },
      );
    } catch (lockErr) {
      if (lockErr instanceof CliError && lockErr.code === 'LOCAL_STATE_LOCKED') {
        const snapRaw = await this.store.read(draftKey).catch(() => undefined);
        const snapDraft = snapRaw !== undefined ? syncDraftSchema.safeParse(snapRaw) : undefined;
        return {
          status: 'WAITING_MCP',
          syncToken: options.syncToken,
          displayName: snapDraft?.success ? snapDraft.data.profile.displayName : 'superun 智能体',
          stage: 'LOCK_WAIT',
          retryAfterSeconds: 3,
          templateVersion: INSTANCE_TEMPLATE_VERSION,
          authorizationStarted: false,
          message: '另一条同步任务正在处理当前智能体，请携带原 syncToken 继续等待完成',
        };
      }
      throw lockErr;
    }
  }

  private async ensureExternalMcpReady(options: {
    draft: PersistedSyncDraft;
    draftKey: string;
    deadline: number;
    remainingTimeoutMs: (capMs?: number) => number;
    management: BotManagementApi;
    signal: AbortSignal;
  }): Promise<{
    draft: PersistedSyncDraft;
    readyStatus?: BotExternalMcpStatus;
    earlyResult?: InstanceSyncResult;
  }> {
    let { draft } = options;
    const { draftKey, deadline, remainingTimeoutMs, management, signal } = options;

    while (true) {
      // 按有效 Bot 串行执行状态查询与单次开通提交（5s 轮询休眠在锁外），避免同目标多令牌并发发出两次开通请求
      const step = await this.runLocked(
        `mcp-provision:${draft.effectiveBotId}`,
        async (): Promise<
          | { done: true; readyStatus?: BotExternalMcpStatus; earlyResult?: InstanceSyncResult }
          | { done: false; status: BotExternalMcpStatus }
        > => {
          const scopedMgmt =
            typeof management.withSignal === 'function' ? management.withSignal(signal) : management;
          let status = await scopedMgmt.queryBotExternalMcpStatus(draft.effectiveBotId, {
            timeoutMs: remainingTimeoutMs(12_000),
          });

          if (status.state === 'READY') {
            if (!isValidHostedMcpUrl(status.mcpUrl, draft.effectiveBotId)) {
              throw new CliError('PROTOCOL_ERROR', '外部 MCP 就绪回执返回了不匹配的连接地址');
            }
            return { done: true, readyStatus: status };
          }

          if (draft.provisionPolicy === 'READY_ONLY') {
            return {
              done: true,
              earlyResult: {
                status: 'MCP_UNAVAILABLE',
                syncToken: draft.syncToken,
                displayName: draft.profile.displayName,
                ...(status.stage ? { stage: status.stage } : {}),
                templateVersion: INSTANCE_TEMPLATE_VERSION,
                authorizationStarted: false,
                message: '当前智能体外部接入尚未就绪，普通打开不触发等待或自动开通',
              },
            };
          }

          if (status.state === 'NOT_CONFIGURED') {
            const canTrigger =
              draft.provisionPolicy === 'ENSURE_READY' &&
              status.stage === 'ON_DEMAND' &&
              status.retryable &&
              !draft.mcpTriggered;
            if (!canTrigger) {
              return {
                done: true,
                earlyResult: {
                  status: 'MCP_UNAVAILABLE',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  ...(status.stage ? { stage: status.stage } : {}),
                  ...(status.errorCode ? { errorCode: status.errorCode } : {}),
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: '当前智能体暂不满足外部接入自动开通条件，已完成设定保存',
                },
              };
            }

            status = await this.triggerExternalMcpOnce(
              scopedMgmt,
              draft.effectiveBotId,
              remainingTimeoutMs(15_000),
              async () => {
                draft = { ...draft, mcpTriggered: true, updatedAt: new Date().toISOString() };
                await this.store.write(draftKey, draft);
              },
            );
            if (status.state === 'READY' && isValidHostedMcpUrl(status.mcpUrl, draft.effectiveBotId)) {
              return { done: true, readyStatus: status };
            }
            if (status.state === 'NOT_CONFIGURED') {
              return {
                done: true,
                earlyResult: {
                  status: 'MCP_UNAVAILABLE',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  ...(status.stage ? { stage: status.stage } : {}),
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: '当前智能体外部接入服务暂未开启，已完成设定保存',
                },
              };
            }
          }

          if (status.state === 'FAILED') {
            const canRetryFailed =
              draft.provisionPolicy === 'ENSURE_READY' &&
              status.retryable &&
              !draft.isGroupLeader &&
              !draft.mcpRetryTriggered;
            if (!canRetryFailed) {
              return {
                done: true,
                earlyResult: {
                  status: 'MCP_FAILED',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  ...(status.stage ? { stage: status.stage } : {}),
                  ...(status.errorCode ? { errorCode: status.errorCode } : {}),
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: `智能体外部接入服务开通未完成（阶段：${status.stage ?? 'UNKNOWN'}）`,
                },
              };
            }

            status = await this.triggerExternalMcpOnce(
              scopedMgmt,
              draft.effectiveBotId,
              remainingTimeoutMs(15_000),
              async () => {
                draft = { ...draft, mcpRetryTriggered: true, updatedAt: new Date().toISOString() };
                await this.store.write(draftKey, draft);
              },
            );
            if (status.state === 'READY' && isValidHostedMcpUrl(status.mcpUrl, draft.effectiveBotId)) {
              return { done: true, readyStatus: status };
            }
            if (status.state === 'FAILED') {
              return {
                done: true,
                earlyResult: {
                  status: 'MCP_FAILED',
                  syncToken: draft.syncToken,
                  displayName: draft.profile.displayName,
                  ...(status.stage ? { stage: status.stage } : {}),
                  ...(status.errorCode ? { errorCode: status.errorCode } : {}),
                  templateVersion: INSTANCE_TEMPLATE_VERSION,
                  authorizationStarted: false,
                  message: `智能体外部接入服务开通失败（${status.errorCode ?? status.stage ?? 'FAILED'}）`,
                },
              };
            }
          }

          if (status.state === 'DISABLED') {
            return {
              done: true,
              earlyResult: {
                status: 'MCP_UNAVAILABLE',
                syncToken: draft.syncToken,
                displayName: draft.profile.displayName,
                ...(status.stage ? { stage: status.stage } : {}),
                ...(status.errorCode ? { errorCode: status.errorCode } : {}),
                templateVersion: INSTANCE_TEMPLATE_VERSION,
                authorizationStarted: false,
                message: '当前智能体外部接入服务不可用，已完成设定保存',
              },
            };
          }

          return { done: false, status };
        },
        { deadline, signal },
      );

      if (step.done) {
        return {
          draft,
          ...(step.readyStatus ? { readyStatus: step.readyStatus } : {}),
          ...(step.earlyResult ? { earlyResult: step.earlyResult } : {}),
        };
      }
      const status = step.status;

      // WAITING_PROJECT / PROVISIONING / VERIFYING：若剩余预算不足一次 5s 轮询，返回 WAITING_MCP 交宿主续等
      if (deadline - Date.now() < 5_500) {
        return {
          draft,
          earlyResult: {
            status: 'WAITING_MCP',
            syncToken: draft.syncToken,
            displayName: draft.profile.displayName,
            stage: status.stage ?? status.state,
            retryAfterSeconds: 5,
            templateVersion: INSTANCE_TEMPLATE_VERSION,
            authorizationStarted: false,
            message: '智能体外部接入服务正在后台初始化，请携带原 syncToken 继续等待就绪',
          },
        };
      }

      try {
        await delay(5_000, undefined, { signal });
      } catch {
        throw new CliError('INTERRUPTED', '已停止等待外部服务开通，远端开通任务仍在继续');
      }
    }
  }

  private async triggerExternalMcpOnce(
    management: BotManagementApi,
    botId: string,
    timeoutMs: number,
    onDispatchedOrAccepted: () => Promise<void>,
  ): Promise<BotExternalMcpStatus> {
    try {
      const res = await management.retryBotExternalMcp(botId, { timeoutMs });
      await onDispatchedOrAccepted();
      return res;
    } catch (err) {
      if (err instanceof CliError && creditCode(err.details.businessCode)) {
        throw err;
      }
      if (err instanceof CliError && err.code === 'OUTCOME_UNKNOWN') {
        await onDispatchedOrAccepted();
        return management.queryBotExternalMcpStatus(botId, { timeoutMs: Math.max(3_000, timeoutMs) });
      }
      throw err;
    }
  }

  private async verifyPublicGatewayMetadata(
    botId: string,
    expectedMcpUrl: string,
    timeoutMs: number,
    outerSignal: AbortSignal,
  ): Promise<void> {
    const parsedUrl = new URL(expectedMcpUrl);
    const wellKnownUrl = `${parsedUrl.origin}/.well-known/oauth-protected-resource/bot-runtime/mcp/bots/${botId}`;
    const hasProxy = hasProxyEnv();

    const fetchMetadataOnce = async (perAttemptMs: number): Promise<Record<string, unknown>> => {
      if (hasProxy) {
        if (!supportsNodeEnvProxy()) {
          throw new CliError(
            'PROTOCOL_ERROR',
            `当前环境配置了 HTTP(S)_PROXY，但 Node.js ${process.version} 低于 v22.21.0，不支持原生 fetch 代理（NODE_USE_ENV_PROXY=1），请升级 Node.js 至 22.21.0+ 或 24.0.0+`,
          );
        }
        if (process.env.NODE_USE_ENV_PROXY !== '1') {
          const execFileAsync = promisify(execFile);
          const script = `
            const res = await fetch(process.argv[1], { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error' });
            if (!res.ok) { console.error('HTTP_' + res.status); process.exit(2); }
            console.log(await res.text());
          `;
          try {
            const { stdout } = await execFileAsync(
              process.execPath,
              ['--input-type=module', '-e', script, wellKnownUrl],
              {
                timeout: perAttemptMs,
                signal: outerSignal,
                env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
              },
            );
            return JSON.parse(stdout) as Record<string, unknown>;
          } catch (err) {
            if (outerSignal.aborted) {
              throw new CliError('INTERRUPTED', '已中断网关元数据核验');
            }
            const stderr =
              typeof (err as { stderr?: unknown })?.stderr === 'string'
                ? (err as { stderr: string }).stderr
                : '';
            const statusMatch = /HTTP_(\d+)/.exec(stderr);
            if (statusMatch?.[1]) {
              throw new CliError(
                'PROTOCOL_ERROR',
                `智能体外部网关受保护资源元数据未就绪（HTTP ${statusMatch[1]}）`,
              );
            }
            throw new CliError('PROTOCOL_ERROR', '通过代理访问智能体外部网关公开资源元数据超时或异常');
          }
        }
      }

      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), perAttemptMs);
      const signal = AbortSignal.any([timeout.signal, outerSignal]);
      try {
        const res = await fetch(wellKnownUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal,
        });
        if (!res.ok) {
          throw new CliError('PROTOCOL_ERROR', `智能体外部网关受保护资源元数据未就绪（HTTP ${res.status}）`);
        }
        return (await res.json()) as Record<string, unknown>;
      } finally {
        clearTimeout(timer);
      }
    };

    const startedAt = Date.now();
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining < 1_000) break;
      try {
        const perAttempt = attempt === 0 && remaining >= 4_500 ? Math.floor(remaining * 0.6) : remaining;
        const body = await fetchMetadataOnce(Math.max(1_000, perAttempt));
        const servers = body.authorization_servers;
        if (
          body.resource !== expectedMcpUrl ||
          !Array.isArray(servers) ||
          servers.length === 0 ||
          typeof servers[0] !== 'string' ||
          !servers[0].startsWith('https://')
        ) {
          throw new CliError('PROTOCOL_ERROR', '智能体外部网关公开资源元数据校验未通过');
        }
        return;
      } catch (err) {
        if (outerSignal.aborted) {
          throw new CliError('INTERRUPTED', '已中断网关元数据核验');
        }
        lastErr = err;
        if (attempt === 0 && timeoutMs - (Date.now() - startedAt) >= 2_500) {
          await delay(1_200, undefined, { signal: outerSignal }).catch(() => undefined);
          continue;
        }
      }
    }

    if (lastErr instanceof CliError) throw lastErr;
    throw new CliError('PROTOCOL_ERROR', '访问智能体外部网关公开资源元数据超时或网络异常');
  }
}
