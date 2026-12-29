/** 组装标准 BotFlowReceipt 回执、自动换取 OAuth 授权链接并同步持久化流程锚点。 */
import type { BotManagementApi, LinkedTemplateSummary } from '../api/bot-management-api.js';
import type { BotConversationMode, BotGatewayClient } from '../transport/bot-gateway-client.js';
import type { OutputWriter } from '../output/writer.js';
import type { ProjectedBotSnapshot } from './message-projector.js';
import type {
  BotActionId,
  BotConfigDiff,
  BotDeliverable,
  BotFlowReceipt,
  BotReceiptMessage,
  BotVerificationOutcome,
  ExecutableBotAction,
  FlowState,
} from './contracts.js';
import type {
  BotFlowStore,
  PendingKbUploadState,
  PendingLocalChoiceState,
  PendingRosterReviewState,
  PersistedActiveTurn,
  PersistedBotFlow,
  PersistedInstanceSyncIntent,
} from './flow-store.js';
import { resolveActionSyncPolicy, type ProvisionPolicy } from './instance/instance-manager.js';
import { computeQuestionRevision } from './question-mapper.js';
import { projectWorkbenchDigest } from './digest-projector.js';
import { buildGuidanceBlock, buildReceiptInstruction, buildStageActions } from './stage-router.js';
import { BotTargetAdapter, factoryWorkspaceUrl, type LoadedFactoryTarget } from './target-adapter.js';

export type BotExecutionContext = {
  endpoint: string;
  locale: string;
  userCode: string;
  management: BotManagementApi;
  gateway: BotGatewayClient;
  adapter: BotTargetAdapter;
  flowStore: BotFlowStore;
  output: OutputWriter;
  signal: AbortSignal;
  onToolActivity?: (activities: string[]) => void;
  currentAction?: BotActionId;
  currentParams?: Record<string, unknown>;
  lastLoadedTarget?: LoadedFactoryTarget;
  lastSavedFlow?: PersistedBotFlow;
  lastResolvedSyncPolicy?: ProvisionPolicy;
  lastResolvedExplicitInstall?: boolean;
};

export function createProgressHandler(
  ctx: BotExecutionContext,
  targetId: string,
  mode: BotConversationMode,
  conversationId?: string,
) {
  return (snapshot: ProjectedBotSnapshot, toolActivities?: string[]) => {
    if (toolActivities?.length) ctx.onToolActivity?.(toolActivities);
    const turnSet = snapshot.hasAnchoredTurn ? new Set(snapshot.turnDisplayMessageIds) : undefined;
    const progressMessages = turnSet
      ? snapshot.messages.filter((m) => m.role === 'assistant' && turnSet.has(m.id))
      : snapshot.messages;
    ctx.output.botProgress({
      targetId,
      conversationId,
      mode,
      sessionStatus: snapshot.sessionStatus,
      subagentStatus: snapshot.subagentStatus,
      backgroundTaskRunning: snapshot.backgroundTaskRunning,
      messages: progressMessages,
      ...(toolActivities?.length ? { toolActivities } : {}),
    });
  };
}

function defaultSummaryForState(
  target: LoadedFactoryTarget,
  mode: BotConversationMode,
  snapshot: ProjectedBotSnapshot,
  configDiff?: BotConfigDiff,
): string {
  const kindLabel = target.kind === 'group' ? '指挥官小队' : '智能体';
  const modeLabel = mode === 'trial' ? '在对话中使用' : '设定调教模式';
  const diffSummary =
    configDiff && (configDiff.changes.length > 0 || configDiff.warnings.length > 0)
      ? `配置已自动保存（v${configDiff.previousVersion} -> v${configDiff.currentVersion}）：${configDiff.changes.join('；') || '配置版本已更新'}`
      : undefined;
  if (snapshot.state === 'WAITING_INPUT' && snapshot.pendingInteraction) {
    return diffSummary
      ? `[${kindLabel} · ${target.name} | ${modeLabel}] ${diffSummary}；当前仍在等待你回答选择题：${snapshot.pendingInteraction.question}`
      : `[${kindLabel} · ${target.name} | ${modeLabel}] 正在等待你回答选择题：${snapshot.pendingInteraction.question}`;
  }
  if (snapshot.state === 'WAITING_AUTH' && snapshot.pendingConnector) {
    return diffSummary
      ? `[${kindLabel} · ${target.name} | ${modeLabel}] ${diffSummary}；当前仍需先在浏览器完成「${snapshot.pendingConnector.connectorKey}」授权后继续`
      : `[${kindLabel} · ${target.name} | ${modeLabel}] 需要先在浏览器完成「${snapshot.pendingConnector.connectorKey}」授权后继续`;
  }
  if (snapshot.state === 'RUNNING' || snapshot.state === 'UNKNOWN') {
    return `[${kindLabel} · ${target.name} | ${modeLabel}] 仍在后台处理中，可继续等待或直接补充说明`;
  }
  if (snapshot.state === 'FAILED') {
    return snapshot.failureReason === 'insufficient_balance'
      ? `[${kindLabel} · ${target.name} | ${modeLabel}] 当前算力余额不足，请充值或切换算力空间后重试`
      : `[${kindLabel} · ${target.name} | ${modeLabel}] 本轮执行中断，可重新发送指令重试`;
  }
  if (diffSummary) {
    return `[${kindLabel} · ${target.name} | ${modeLabel}] ${diffSummary}`;
  }
  return mode === 'trial'
    ? `[${kindLabel} · ${target.name} | 在对话中使用] 本轮回复已完成`
    : `[${kindLabel} · ${target.name} | 设定调教模式] 本轮回复已完成`;
}

export async function finalizeTargetReceipt(
  ctx: BotExecutionContext,
  options: {
    flowId: string;
    existingFlow?: PersistedBotFlow;
    target: LoadedFactoryTarget;
    mode: BotConversationMode;
    snapshot: ProjectedBotSnapshot;
    conversationId?: string;
    conversationMode?: BotConversationMode;
    activeTurn?: PersistedActiveTurn | null;
    pendingRosterReview?: PendingRosterReviewState | null;
    pendingKbUpload?: PendingKbUploadState | null;
    activeMembers?: Array<{ botId: string; name: string; status: string }>;
    /** 是否将底层会话快照中的消息与产物投影到回执（非对话类配置写入/面板/查询应传 false，避免复述旧轮聊天内容）。 */
    includeSnapshotMessages?: boolean;
    onlyCurrentTurnMessages?: boolean;
    extraMessages?: BotReceiptMessage[];
    extraDeliverables?: BotDeliverable[];
    summary?: string;
    verification?: {
      outcome: BotVerificationOutcome;
      configDiff?: BotConfigDiff;
      evidence?: Record<string, unknown>;
    };
    overrideActions?: ExecutableBotAction[];
    overrideState?: FlowState;
    pendingLocalChoice?: PendingLocalChoiceState;
    linkedTemplate?: LinkedTemplateSummary;
    fetchDistributionMeta?: boolean;
  },
): Promise<BotFlowReceipt> {
  const { target, mode, snapshot } = options;

  let linkedTemplate = options.linkedTemplate;
  if (options.fetchDistributionMeta && linkedTemplate === undefined) {
    linkedTemplate = await ctx.management
      .queryLinkedTemplate(target.effectiveBot.botId)
      .catch(() => undefined);
  }

  let connectorAuthUrl: string | undefined;
  let connectorAuthFetchFailed = false;
  if (snapshot.state === 'WAITING_AUTH' && snapshot.pendingConnector?.actionId) {
    const card = snapshot.pendingConnector;
    const runtimeConv = await ctx.adapter
      .resolveRuntimeConversation(target, mode, options.conversationId, ctx.signal, {
        sourceBotId: card.sourceBotId,
        sourceConversationId: card.sourceConversationId,
      })
      .catch(() => undefined);
    if (runtimeConv?.conversationId) {
      const authRes = await ctx.gateway
        .getConnectorAuthorizationUrl(
          runtimeConv.botId,
          runtimeConv.conversationId,
          card.cardId,
          card.actionId!,
          {
            groupId: runtimeConv.groupId,
            trialTargetId: runtimeConv.trialTargetId,
            signal: ctx.signal,
          },
        )
        .catch(() => {
          connectorAuthFetchFailed = true;
          return undefined;
        });
      connectorAuthUrl = authRes?.authorizationUrl;
    } else {
      connectorAuthFetchFailed = true;
    }
  }

  const includeSnapshotMessages = options.includeSnapshotMessages !== false;
  let snapshotMessages: BotReceiptMessage[] = [];
  let verifiedDeliverables: BotDeliverable[] = [];
  if (includeSnapshotMessages) {
    const projected = ctx.adapter.projectReceiptMessages(
      target,
      mode,
      snapshot,
      options.onlyCurrentTurnMessages ?? true,
    );
    snapshotMessages = projected.messages;
    const allowedConversationIds = new Set<string>(
      [
        ...(options.conversationId ? [options.conversationId] : []),
        ...(target.kind === 'group' ? Object.values(snapshot.botConversations) : []),
      ].filter(Boolean),
    );
    verifiedDeliverables = await ctx.adapter.verifySandboxDeliverables(
      target,
      mode,
      projected.deliverables,
      allowedConversationIds,
    );
  }
  const messages = [...(options.extraMessages ?? []), ...snapshotMessages];
  const deliverables = [...(options.extraDeliverables ?? []), ...verifiedDeliverables];

  const digest = projectWorkbenchDigest(target, {
    backgroundTaskRunning: snapshot.backgroundTaskRunning,
    activeMembers: options.activeMembers,
    linkedTemplate,
  });

  const actions =
    options.overrideActions ??
    buildStageActions({
      target,
      mode,
      snapshot,
      digest,
      connectorAuthUrl,
    });

  const pendingQuestion =
    snapshot.state === 'WAITING_INPUT' && snapshot.pendingInteraction
      ? {
          id: snapshot.pendingInteraction.questionId,
          revision: computeQuestionRevision(snapshot.pendingInteraction),
          sourceBotId: snapshot.pendingInteraction.sourceBotId,
          sourceConversationId: snapshot.pendingInteraction.sourceConversationId,
        }
      : undefined;

  const pendingConnector =
    snapshot.state === 'WAITING_AUTH' && snapshot.pendingConnector
      ? {
          cardId: snapshot.pendingConnector.cardId,
          connectorKey: snapshot.pendingConnector.connectorKey,
          ...(snapshot.pendingConnector.actionId ? { actionId: snapshot.pendingConnector.actionId } : {}),
          ...(snapshot.pendingConnector.sourceBotId
            ? { sourceBotId: snapshot.pendingConnector.sourceBotId }
            : {}),
          ...(snapshot.pendingConnector.sourceConversationId
            ? { sourceConversationId: snapshot.pendingConnector.sourceConversationId }
            : {}),
        }
      : undefined;

  const sameTarget = !options.existingFlow?.targetId || options.existingFlow.targetId === target.targetId;
  const cidMode = options.conversationMode ?? mode;
  const setupConversationId =
    cidMode === 'setup' && options.conversationId
      ? options.conversationId
      : sameTarget
        ? options.existingFlow?.setupConversationId
        : undefined;
  const trialConversationId =
    cidMode === 'trial' && options.conversationId
      ? options.conversationId
      : sameTarget
        ? options.existingFlow?.trialConversationId
        : undefined;

  const stillRunning = snapshot.state === 'RUNNING' || snapshot.state === 'UNKNOWN';
  const nextActiveTurn =
    options.activeTurn === null
      ? undefined
      : (options.activeTurn ?? (stillRunning && sameTarget ? options.existingFlow?.activeTurn : undefined));
  const nextRosterReview =
    options.pendingRosterReview === null
      ? undefined
      : (options.pendingRosterReview ?? (sameTarget ? options.existingFlow?.pendingRosterReview : undefined));
  const nextKbUpload =
    options.pendingKbUpload === null
      ? undefined
      : (options.pendingKbUpload ?? (sameTarget ? options.existingFlow?.pendingKbUpload : undefined));

  const localChoice: PendingLocalChoiceState | undefined = options.pendingLocalChoice
    ? {
        ...options.pendingLocalChoice,
        targetId: options.pendingLocalChoice.targetId ?? target.targetId,
      }
    : undefined;

  const effectiveState =
    options.overrideState ?? (options.pendingLocalChoice ? 'WAITING_INPUT' : snapshot.state);

  const actionPolicy = ctx.currentAction
    ? resolveActionSyncPolicy({
        action: ctx.currentAction,
        mode,
        params: ctx.currentParams,
        outcome: options.verification?.outcome,
        hasPendingWrite: Boolean(nextRosterReview || nextKbUpload),
        existingIntent: sameTarget ? options.existingFlow?.instanceSyncIntent : undefined,
        targetId: target.targetId,
      })
    : undefined;

  const keepSyncIntentPending =
    actionPolicy !== undefined &&
    (effectiveState === 'RUNNING' ||
      effectiveState === 'UNKNOWN' ||
      effectiveState === 'WAITING_INPUT' ||
      effectiveState === 'WAITING_AUTH' ||
      Boolean(nextRosterReview) ||
      Boolean(nextKbUpload));

  const nextInstanceSyncIntent: PersistedInstanceSyncIntent | undefined = keepSyncIntentPending
    ? {
        policy: actionPolicy.policy,
        targetId: target.targetId,
        originAction: actionPolicy.originAction,
        ...(actionPolicy.explicitInstall ? { explicitInstall: true } : {}),
      }
    : undefined;

  const savedFlow = await ctx.flowStore.saveFlow(
    {
      flowId: options.flowId,
      workspaceId: target.workspaceId ?? null,
      targetKind: target.kind,
      targetId: target.targetId,
      mode,
      ...(setupConversationId ? { setupConversationId } : {}),
      ...(trialConversationId ? { trialConversationId } : {}),
      ...(nextActiveTurn ? { activeTurn: nextActiveTurn } : {}),
      ...(pendingQuestion
        ? {
            pendingQuestionId: pendingQuestion.id,
            pendingQuestionRevision: pendingQuestion.revision,
            ...(pendingQuestion.sourceBotId
              ? { pendingQuestionSourceBotId: pendingQuestion.sourceBotId }
              : {}),
            ...(pendingQuestion.sourceConversationId
              ? { pendingQuestionSourceConversationId: pendingQuestion.sourceConversationId }
              : {}),
          }
        : {}),
      ...(pendingConnector ? { pendingConnector } : {}),
      ...(localChoice
        ? {
            pendingLocalChoice: localChoice,
            pendingLocalChoiceKey: localChoice.key,
            pendingLocalChoiceRevision: localChoice.revision,
          }
        : {}),
      ...(nextRosterReview ? { pendingRosterReview: nextRosterReview } : {}),
      ...(nextKbUpload ? { pendingKbUpload: nextKbUpload } : {}),
      ...(nextInstanceSyncIntent ? { instanceSyncIntent: nextInstanceSyncIntent } : {}),
    },
    options.existingFlow ? { expectedFlowRevision: options.existingFlow.flowRevision } : {},
  );

  ctx.lastLoadedTarget = target;
  ctx.lastSavedFlow = savedFlow;
  ctx.lastResolvedSyncPolicy = actionPolicy?.policy;
  ctx.lastResolvedExplicitInstall = Boolean(actionPolicy?.explicitInstall);

  const baseSummary =
    options.summary ?? defaultSummaryForState(target, mode, snapshot, options.verification?.configDiff);
  const summary =
    connectorAuthFetchFailed && snapshot.state === 'WAITING_AUTH'
      ? `${baseSummary}（当前暂未拉取到授权地址，可执行「重新获取授权链接」重试）`
      : baseSummary;

  const guidanceHeading = options.overrideActions ? '你可以继续操作：' : '接下来，你可以：';
  const guidance =
    effectiveState === 'COMPLETED' && actions.length > 0
      ? buildGuidanceBlock(actions, guidanceHeading)
      : undefined;

  const instruction = buildReceiptInstruction({
    target,
    mode,
    state: effectiveState,
    actions,
    guidance,
    hasPendingLocalChoice: Boolean(options.pendingLocalChoice),
    isSubmenu: Boolean(options.overrideActions),
  });

  return {
    flowId: options.flowId,
    target: {
      endpoint: ctx.endpoint,
      workspaceId: target.workspaceId ?? null,
      kind: target.kind,
      id: target.targetId,
      name: target.name,
      ...(target.kind === 'group' ? { leaderBotId: target.leaderBotId } : {}),
      mode,
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      workspaceUrl: factoryWorkspaceUrl(ctx.endpoint, target.kind, target.targetId),
    },
    state: effectiveState,
    summary,
    instruction,
    ...(guidance ? { guidance } : {}),
    digest,
    messages,
    ...(deliverables.length > 0 ? { deliverables } : {}),
    ...(options.verification ? { verification: options.verification } : {}),
    actions,
  };
}
