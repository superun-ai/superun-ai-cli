/** 双模式对话（setup 调教 / trial 隔离试聊）、试聊重置、统一题卡作答与连接器 OAuth 授权闭环执行器。 */
import type { BotConversationMode } from '../../transport/bot-gateway-client.js';
import { CliError } from '../../output/exit-codes.js';
import { object, text } from '../../contracts/value.js';
import type {
  BotActionRequest,
  BotConfigDiff,
  BotFlowReceipt,
  BotVerificationOutcome,
} from '../contracts.js';
import type { PersistedActiveTurn, PersistedBotFlow } from '../flow-store.js';
import type { ProjectedBotSnapshot } from '../message-projector.js';
import { attachSetupContext, botSetupContextState, groupSetupContextState } from '../setup-protocol.js';
import {
  computeQuestionRevision,
  projectPendingQuestionInputSpec,
  resolveQuestionAnswerPayload,
} from '../question-mapper.js';
import { computeBotConfigDiff } from '../digest-projector.js';
import type { LoadedFactoryTarget } from '../target-adapter.js';
import {
  createProgressHandler,
  finalizeTargetReceipt,
  type BotExecutionContext,
} from '../receipt-builder.js';

async function evaluateTurnOutcome(
  ctx: BotExecutionContext,
  targetId: string,
  beforeTarget: LoadedFactoryTarget,
  mode: BotConversationMode,
  snapshot: ProjectedBotSnapshot,
): Promise<{
  afterTarget: LoadedFactoryTarget;
  verification?: {
    outcome: BotVerificationOutcome;
    configDiff?: BotConfigDiff;
    evidence?: Record<string, unknown>;
  };
  readbackFailedWarning?: string;
}> {
  if (snapshot.state === 'RUNNING' || snapshot.state === 'UNKNOWN' || snapshot.state === 'FAILED') {
    return { afterTarget: beforeTarget };
  }

  let afterTarget = beforeTarget;
  let configDiff: BotConfigDiff | undefined;
  let configReadbackVerified = true;
  if (mode === 'setup') {
    try {
      afterTarget = await ctx.adapter.loadTarget(targetId);
      configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
    } catch {
      configReadbackVerified = false;
    }
  }

  const hasAuthoritativeReply =
    snapshot.turnAssistantReplies.length > 0 ||
    snapshot.state === 'WAITING_INPUT' ||
    snapshot.state === 'WAITING_AUTH';

  if (!configDiff && !hasAuthoritativeReply) {
    return {
      afterTarget,
      ...(!configReadbackVerified
        ? {
            verification: {
              outcome: 'QUERY_RESULT',
              evidence: {
                state: snapshot.state,
                replyCount: snapshot.turnAssistantReplies.length,
                configReadbackVerified: false,
              },
            },
            readbackFailedWarning: '（本轮已结束，但最新配置回读失败，请执行 target.open 核对设定版本）',
          }
        : {}),
    };
  }

  return {
    afterTarget,
    verification: {
      outcome: configDiff ? 'CONFIG_SAVED' : 'MESSAGE_REPLIED',
      ...(configDiff ? { configDiff } : {}),
      evidence: {
        state: snapshot.state,
        replyCount: snapshot.turnAssistantReplies.length,
        ...(mode === 'setup' ? { configReadbackVerified } : {}),
      },
    },
    ...(!configReadbackVerified
      ? { readbackFailedWarning: '（注意：最新配置回读超时，设定变更尚未核实，请重新打开核对）' }
      : {}),
  };
}

function rethrowPostAcceptCasConflict(
  error: unknown,
  context: {
    flowId: string;
    targetId: string;
    mode: BotConversationMode;
    acceptedTurn: PersistedActiveTurn | undefined;
  },
): never {
  const { acceptedTurn, flowId, targetId, mode } = context;
  if (acceptedTurn && error instanceof CliError && error.code === 'STALE_INTERACTION') {
    throw new CliError(
      'STALE_INTERACTION',
      '消息或回答已被远端网关受理，但当前本地流程记录已被并发步骤推进；已保留 CAS 拒绝覆盖新状态（严禁重复发送，请使用返回的消息锚点执行 turn.wait 续等）',
      {
        ...error.details,
        remoteAccepted: true,
        retryable: false,
        targetId,
        mode,
        conversationId: acceptedTurn.conversationId ?? null,
        messageId: acceptedTurn.sentMessageId ?? null,
        sentMessageId: acceptedTurn.sentMessageId ?? null,
        preSendLastEventId: acceptedTurn.preSendLastEventId ?? null,
        resumeAction: {
          action: 'turn.wait',
          flowId,
          targetId,
          mode,
          input: {
            params: {
              ...(acceptedTurn.conversationId ? { conversationId: acceptedTurn.conversationId } : {}),
              ...(acceptedTurn.sentMessageId ? { sentMessageId: acceptedTurn.sentMessageId } : {}),
              ...(acceptedTurn.preSendLastEventId
                ? { preSendLastEventId: acceptedTurn.preSendLastEventId }
                : {}),
              ...(typeof acceptedTurn.baselineConfigVersion === 'number'
                ? { baselineConfigVersion: acceptedTurn.baselineConfigVersion }
                : {}),
            },
          },
        },
      },
    );
  }
  throw error;
}

export async function executeSendMessage(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const rawText = req.input?.text?.trim() ?? '';
  const files = req.input?.files ?? [];
  if (files.length > 10) {
    throw new CliError('INVALID_ARGUMENT', '每条消息最多附带 10 个本地文件');
  }
  if (!rawText && files.length === 0) {
    throw new CliError(
      'INVALID_ARGUMENT',
      '发送消息时请至少提供文字内容（input.text）或本地附件（input.files）',
    );
  }

  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const routineId = text(params.routineId);
  const toBotId = req.input?.toBotId?.trim();

  let outgoingText = rawText;
  if (mode === 'setup') {
    const setupState =
      beforeTarget.kind === 'bot'
        ? botSetupContextState(beforeTarget.bot, ctx.locale)
        : groupSetupContextState(beforeTarget.group, beforeTarget.effectiveBot, ctx.locale);
    outgoingText = attachSetupContext(rawText, setupState, routineId);
  }

  const explicitCid =
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId;
  const baselineVersion =
    beforeTarget.kind === 'group' ? beforeTarget.group.version : beforeTarget.effectiveBot.version;

  let persistedFlow = existingFlow;
  let acceptedTurn: PersistedActiveTurn | undefined;

  let result;
  try {
    result = await ctx.adapter.sendPayloadAndWait(beforeTarget, {
      mode,
      payload: {
        text: outgoingText,
        ...(toBotId && beforeTarget.kind === 'group' ? { to_bot_id: toBotId } : {}),
      },
      localFiles: files,
      conversationId: explicitCid,
      timeoutSeconds: req.waitTimeoutSeconds,
      onMessageAccepted: async (anchor) => {
        acceptedTurn = {
          mode,
          ...(anchor.conversationId ? { conversationId: anchor.conversationId } : {}),
          ...(anchor.sentMessageId ? { sentMessageId: anchor.sentMessageId } : {}),
          ...(anchor.preSendLastEventId ? { preSendLastEventId: anchor.preSendLastEventId } : {}),
          ...(typeof baselineVersion === 'number' ? { baselineConfigVersion: baselineVersion } : {}),
        };
        persistedFlow = await ctx.flowStore.saveFlow(
          {
            flowId,
            workspaceId: beforeTarget.workspaceId ?? null,
            targetKind: beforeTarget.kind,
            targetId: beforeTarget.targetId,
            mode,
            ...(mode === 'setup'
              ? { setupConversationId: anchor.conversationId ?? existingFlow?.setupConversationId }
              : existingFlow?.setupConversationId
                ? { setupConversationId: existingFlow.setupConversationId }
                : {}),
            ...(mode === 'trial'
              ? { trialConversationId: anchor.conversationId ?? existingFlow?.trialConversationId }
              : existingFlow?.trialConversationId
                ? { trialConversationId: existingFlow.trialConversationId }
                : {}),
            activeTurn: acceptedTurn,
            ...(mode === 'setup'
              ? {
                  instanceSyncIntent: {
                    policy: 'ENSURE_READY',
                    targetId: beforeTarget.targetId,
                    originAction: 'setup.send',
                  },
                }
              : {}),
          },
          persistedFlow ? { expectedFlowRevision: persistedFlow.flowRevision } : {},
        );
      },
      onProgress: createProgressHandler(ctx, targetId, mode, explicitCid),
      signal: ctx.signal,
    });
  } catch (sendErr) {
    rethrowPostAcceptCasConflict(sendErr, { flowId, targetId: beforeTarget.targetId, mode, acceptedTurn });
  }

  const evaluated = await evaluateTurnOutcome(ctx, targetId, beforeTarget, mode, result.snapshot);
  const stillRunning = result.snapshot.state === 'RUNNING' || result.snapshot.state === 'UNKNOWN';

  try {
    return await finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: persistedFlow,
      target: evaluated.afterTarget,
      mode,
      snapshot: result.snapshot,
      conversationId: result.conversationId,
      activeTurn: stillRunning ? acceptedTurn : null,
      activeMembers: result.activeMembers,
      onlyCurrentTurnMessages: true,
      ...(evaluated.readbackFailedWarning
        ? {
            summary: `[${beforeTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${beforeTarget.name} | 设定调教模式] 本轮回复已完成${evaluated.readbackFailedWarning}`,
          }
        : {}),
      ...(evaluated.verification ? { verification: evaluated.verification } : {}),
    });
  } catch (finalizeErr) {
    rethrowPostAcceptCasConflict(finalizeErr, {
      flowId,
      targetId: beforeTarget.targetId,
      mode,
      acceptedTurn,
    });
  }
}

export async function executeSwitchToTrial(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const current = await ctx.adapter.readConversationSnapshot(
    loaded,
    'trial',
    existingFlow?.trialConversationId,
    ctx.signal,
  );
  const hasHistory = current.snapshot.messages.length > 0;
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: loaded,
    mode: 'trial',
    snapshot: current.snapshot,
    conversationId: current.conversationId,
    activeMembers: current.activeMembers,
    onlyCurrentTurnMessages: true,
    extraMessages: hasHistory
      ? []
      : [
          {
            id: 'trial-welcome-hint',
            source: 'system_notice',
            role: 'assistant',
            text: '已进入对话中使用，可以直接发送消息进行使用了。',
          },
        ],
    summary: `[${loaded.kind === 'group' ? '指挥官小队' : '智能体'} · ${loaded.name} | 在对话中使用] 已进入对话中使用，可以直接发送消息进行使用了`,
  });
}

export async function executeResetTrial(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const beforeTrial = await ctx.adapter.readConversationSnapshot(loaded, 'trial', undefined, ctx.signal, {
    includeLegacyFallback: false,
  });
  const alreadyEmpty =
    !beforeTrial.conversationId &&
    beforeTrial.snapshot.state === 'COMPLETED' &&
    beforeTrial.snapshot.messages.length === 0 &&
    beforeTrial.snapshot.pendingInteraction === null &&
    beforeTrial.snapshot.pendingConnector === null &&
    !beforeTrial.snapshot.backgroundTaskRunning;
  const resetResult = alreadyEmpty
    ? { reset: true }
    : await ctx.gateway.resetTrialConversation(loaded.kind, loaded.targetId, ctx.signal);
  const cleanedFlow = existingFlow ? { ...existingFlow, trialConversationId: undefined } : undefined;
  const fresh = alreadyEmpty
    ? beforeTrial
    : await ctx.adapter.readConversationSnapshot(loaded, 'trial', undefined, ctx.signal, {
        includeLegacyFallback: false,
      });
  const verifiedCleanReset =
    fresh.snapshot.state === 'COMPLETED' &&
    (!fresh.conversationId ||
      (fresh.conversationId !== resetResult.archivedId &&
        (fresh.snapshot.runtimeStatus === 'idle' || fresh.snapshot.runtimeStatus === 'terminated'))) &&
    fresh.snapshot.messages.length === 0 &&
    fresh.snapshot.pendingInteraction === null &&
    fresh.snapshot.pendingConnector === null &&
    !fresh.snapshot.backgroundTaskRunning;
  if (!verifiedCleanReset) {
    throw new CliError(
      'OUTCOME_UNKNOWN',
      '试聊重置请求已返回，但复读默认试聊会话未能证明已清空且空闲（仍存在历史消息、待处理卡片或未知/运行中状态），未确认清空成功',
      {
        targetId: loaded.targetId,
        archivedId: resetResult.archivedId ?? null,
        state: fresh.snapshot.state,
        remainingMessages: fresh.snapshot.messages.length,
        runtimeStatus: fresh.snapshot.runtimeStatus,
      },
    );
  }
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: cleanedFlow,
    target: loaded,
    mode: 'trial',
    snapshot: fresh.snapshot,
    conversationId: undefined,
    activeTurn: null,
    onlyCurrentTurnMessages: true,
    extraMessages: [
      {
        id: 'trial-reset-notice',
        source: 'system_notice',
        role: 'assistant',
        text: '已开启新对话，可以直接发送消息进行使用了。',
      },
    ],
    summary: `[${loaded.kind === 'group' ? '指挥官小队' : '智能体'} · ${loaded.name} | 在对话中使用] 已开启新对话，可以直接发送消息进行使用了`,
    verification: {
      outcome: 'TRIAL_RESET',
      evidence: resetResult,
    },
  });
}

export async function executeSwitchToSetup(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const current = await ctx.adapter.readConversationSnapshot(
    loaded,
    'setup',
    existingFlow?.setupConversationId,
    ctx.signal,
  );
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: loaded,
    mode: 'setup',
    snapshot: current.snapshot,
    conversationId: current.conversationId,
    activeMembers: current.activeMembers,
    onlyCurrentTurnMessages: true,
    summary: `[${loaded.kind === 'group' ? '指挥官小队' : '智能体'} · ${loaded.name} | 设定调教模式] 已进入设置模式，可继续对话修改职责、配置能力资料或发布模板`,
  });
}

export async function executeQuestionAnswer(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const explicitCid =
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId;

  // 提交前先读取服务端最新待答题（排除只读 legacy 旧历史题卡），防止旧题已失效或误投新会话
  const live = await ctx.adapter.readConversationSnapshot(beforeTarget, mode, explicitCid, ctx.signal, {
    includeLegacyFallback: false,
  });
  const pending = live.snapshot.pendingInteraction;
  if (!pending) {
    throw new CliError(
      'STALE_INTERACTION',
      '当前会话已没有待回答的选择题卡（可能已答过或已更新），请查看最新状态',
      { conversationId: live.conversationId ?? null },
    );
  }

  const latestRevision = computeQuestionRevision(pending);
  let persistedFlow = existingFlow;
  const refreshFlowQuestion = async () => {
    persistedFlow = await ctx.flowStore.saveFlow(
      {
        flowId,
        workspaceId: beforeTarget.workspaceId ?? null,
        targetKind: beforeTarget.kind,
        targetId: beforeTarget.targetId,
        mode,
        ...(mode === 'setup'
          ? { setupConversationId: live.conversationId ?? existingFlow?.setupConversationId }
          : existingFlow?.setupConversationId
            ? { setupConversationId: existingFlow.setupConversationId }
            : {}),
        ...(mode === 'trial'
          ? { trialConversationId: live.conversationId ?? existingFlow?.trialConversationId }
          : existingFlow?.trialConversationId
            ? { trialConversationId: existingFlow.trialConversationId }
            : {}),
        pendingQuestionId: pending.questionId,
        pendingQuestionRevision: latestRevision,
        ...(pending.sourceBotId ? { pendingQuestionSourceBotId: pending.sourceBotId } : {}),
        ...(pending.sourceConversationId
          ? { pendingQuestionSourceConversationId: pending.sourceConversationId }
          : {}),
        instanceSyncIntent:
          existingFlow?.instanceSyncIntent?.targetId === beforeTarget.targetId
            ? existingFlow.instanceSyncIntent
            : {
                policy: 'SKIP',
                targetId: beforeTarget.targetId,
                originAction: 'question.answer',
              },
      },
      persistedFlow ? { expectedFlowRevision: persistedFlow.flowRevision } : {},
    );
  };

  if (existingFlow?.pendingQuestionId && existingFlow.pendingQuestionId !== pending.questionId) {
    await refreshFlowQuestion();
    throw new CliError('STALE_INTERACTION', '服务端已切换到新的选择题卡，已刷新最新题卡，请确认后再选择', {
      previousQuestionId: existingFlow.pendingQuestionId,
      currentQuestionId: pending.questionId,
      expectedRevision: latestRevision,
      latestInputSpec: projectPendingQuestionInputSpec(pending),
    });
  }

  if (
    existingFlow?.pendingQuestionSourceConversationId &&
    pending.sourceConversationId &&
    existingFlow.pendingQuestionSourceConversationId !== pending.sourceConversationId
  ) {
    await refreshFlowQuestion();
    throw new CliError('STALE_INTERACTION', '当前待答题卡所属会话已变化，请读取最新题卡后再提交', {
      currentQuestionId: pending.questionId,
      expectedRevision: latestRevision,
      latestInputSpec: projectPendingQuestionInputSpec(pending),
    });
  }

  let payload;
  try {
    // 小队题卡直接按出题成员/指挥官的 (botId, conversationId) + ?group_id= 提交，不拼接群消息专用的 to_bot_id
    payload = resolveQuestionAnswerPayload(pending, req.input, mode, {
      requireRevision: true,
    });
  } catch (error) {
    if (error instanceof CliError && error.code === 'STALE_INTERACTION') {
      await refreshFlowQuestion();
      throw new CliError('STALE_INTERACTION', error.message, {
        ...error.details,
        flowId,
        latestInputSpec: projectPendingQuestionInputSpec(pending),
      });
    }
    throw error;
  }

  let groupQuestionTarget: { botId: string; conversationId: string } | undefined;
  if (beforeTarget.kind === 'group') {
    const qBotId = pending.sourceBotId ?? beforeTarget.leaderBotId;
    const qConvId =
      pending.sourceConversationId ??
      live.snapshot.botConversations[qBotId] ??
      (qBotId === beforeTarget.leaderBotId ? (live.conversationId ?? explicitCid) : undefined) ??
      (mode === 'trial' ? 'default_conversation' : 'setup_conversation');
    groupQuestionTarget = { botId: qBotId, conversationId: qConvId };
  }

  const baselineVersion =
    beforeTarget.kind === 'group' ? beforeTarget.group.version : beforeTarget.effectiveBot.version;
  let acceptedTurn: PersistedActiveTurn | undefined;

  let result;
  try {
    result = await ctx.adapter.sendPayloadAndWait(beforeTarget, {
      mode,
      payload,
      conversationId: live.conversationId ?? explicitCid,
      ...(groupQuestionTarget ? { questionTarget: groupQuestionTarget } : {}),
      timeoutSeconds: req.waitTimeoutSeconds,
      onMessageAccepted: async (anchor) => {
        acceptedTurn = {
          mode,
          ...(anchor.conversationId ? { conversationId: anchor.conversationId } : {}),
          ...(anchor.sentMessageId ? { sentMessageId: anchor.sentMessageId } : {}),
          ...(anchor.preSendLastEventId ? { preSendLastEventId: anchor.preSendLastEventId } : {}),
          ...(typeof baselineVersion === 'number' ? { baselineConfigVersion: baselineVersion } : {}),
        };
        persistedFlow = await ctx.flowStore.saveFlow(
          {
            flowId,
            workspaceId: beforeTarget.workspaceId ?? null,
            targetKind: beforeTarget.kind,
            targetId: beforeTarget.targetId,
            mode,
            ...(mode === 'setup'
              ? { setupConversationId: anchor.conversationId ?? existingFlow?.setupConversationId }
              : existingFlow?.setupConversationId
                ? { setupConversationId: existingFlow.setupConversationId }
                : {}),
            ...(mode === 'trial'
              ? { trialConversationId: anchor.conversationId ?? existingFlow?.trialConversationId }
              : existingFlow?.trialConversationId
                ? { trialConversationId: existingFlow.trialConversationId }
                : {}),
            activeTurn: acceptedTurn,
            instanceSyncIntent:
              existingFlow?.instanceSyncIntent?.targetId === beforeTarget.targetId
                ? existingFlow.instanceSyncIntent
                : {
                    policy: 'SKIP',
                    targetId: beforeTarget.targetId,
                    originAction: 'question.answer',
                  },
          },
          persistedFlow ? { expectedFlowRevision: persistedFlow.flowRevision } : {},
        );
      },
      onProgress: createProgressHandler(ctx, targetId, mode, live.conversationId ?? explicitCid),
      signal: ctx.signal,
    });
  } catch (sendErr) {
    rethrowPostAcceptCasConflict(sendErr, { flowId, targetId: beforeTarget.targetId, mode, acceptedTurn });
  }

  const evaluated = await evaluateTurnOutcome(ctx, targetId, beforeTarget, mode, result.snapshot);
  const stillRunning = result.snapshot.state === 'RUNNING' || result.snapshot.state === 'UNKNOWN';

  try {
    return await finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: persistedFlow,
      target: evaluated.afterTarget,
      mode,
      snapshot: result.snapshot,
      conversationId: result.conversationId,
      activeTurn: stillRunning ? acceptedTurn : null,
      activeMembers: result.activeMembers,
      onlyCurrentTurnMessages: true,
      ...(evaluated.readbackFailedWarning
        ? {
            summary: `[${beforeTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${beforeTarget.name} | 设定调教模式] 回答已处理${evaluated.readbackFailedWarning}`,
          }
        : {}),
      ...(evaluated.verification ? { verification: evaluated.verification } : {}),
    });
  } catch (finalizeErr) {
    rethrowPostAcceptCasConflict(finalizeErr, {
      flowId,
      targetId: beforeTarget.targetId,
      mode,
      acceptedTurn,
    });
  }
}

export async function executeConnectorAuthorize(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const explicitCid =
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId;
  const live = await ctx.adapter.readConversationSnapshot(loaded, mode, explicitCid, ctx.signal, {
    includeLegacyFallback: false,
  });
  const params = object(req.input?.params);
  const liveCard = live.snapshot.pendingConnector;
  const cardId = text(params.cardId) ?? liveCard?.cardId ?? existingFlow?.pendingConnector?.cardId;
  const actionId = text(params.actionId) ?? liveCard?.actionId ?? existingFlow?.pendingConnector?.actionId;
  if (!cardId || !actionId) {
    throw new CliError('BUSINESS_ERROR', '当前会话没有待授权的连接器卡片或缺少 actionId');
  }
  const cardSource = {
    sourceBotId: liveCard?.sourceBotId ?? existingFlow?.pendingConnector?.sourceBotId,
    sourceConversationId:
      liveCard?.sourceConversationId ?? existingFlow?.pendingConnector?.sourceConversationId,
  };
  const runtimeConv = await ctx.adapter.resolveRuntimeConversation(
    loaded,
    mode,
    live.conversationId ?? explicitCid,
    ctx.signal,
    cardSource,
  );
  if (!runtimeConv.conversationId) {
    throw new CliError('BUSINESS_ERROR', '未能定位连接器授权所属的活跃会话');
  }
  const { authorizationUrl } = await ctx.gateway.getConnectorAuthorizationUrl(
    runtimeConv.botId,
    runtimeConv.conversationId,
    cardId,
    actionId,
    {
      groupId: runtimeConv.groupId,
      trialTargetId: runtimeConv.trialTargetId,
      signal: ctx.signal,
    },
  );
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: loaded,
    mode,
    snapshot: live.snapshot,
    conversationId: live.conversationId ?? explicitCid,
    activeMembers: live.activeMembers,
    extraMessages: [
      {
        id: `oauth-url-${cardId}`,
        source: 'system_notice',
        role: 'assistant',
        text: `请在浏览器打开以下链接完成授权，完成后执行「确认授权并继续」：\n${authorizationUrl}`,
      },
    ],
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: { cardId, actionId, authorizationUrl, botId: runtimeConv.botId },
    },
  });
}

export async function executeConnectorConfirm(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const explicitCid =
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId;
  const live = await ctx.adapter.readConversationSnapshot(beforeTarget, mode, explicitCid, ctx.signal, {
    includeLegacyFallback: false,
  });
  const params = object(req.input?.params);
  const liveCard = live.snapshot.pendingConnector;
  const cardId = text(params.cardId) ?? liveCard?.cardId ?? existingFlow?.pendingConnector?.cardId;
  const actionId = text(params.actionId) ?? liveCard?.actionId ?? existingFlow?.pendingConnector?.actionId;
  const cancel = params.cancel === true;
  if (!cardId || !actionId) {
    throw new CliError('BUSINESS_ERROR', '当前没有待确认的连接器授权卡片');
  }
  const cardSource = {
    sourceBotId: liveCard?.sourceBotId ?? existingFlow?.pendingConnector?.sourceBotId,
    sourceConversationId:
      liveCard?.sourceConversationId ?? existingFlow?.pendingConnector?.sourceConversationId,
  };
  const runtimeConv = await ctx.adapter.resolveRuntimeConversation(
    beforeTarget,
    mode,
    live.conversationId ?? explicitCid,
    ctx.signal,
    cardSource,
  );
  if (!runtimeConv.conversationId) {
    throw new CliError('BUSINESS_ERROR', '未能定位连接器授权所属会话');
  }

  const finishRes = await ctx.gateway.finishConnectorAction(
    runtimeConv.botId,
    runtimeConv.conversationId,
    cardId,
    actionId,
    cancel,
    {
      groupId: runtimeConv.groupId,
      trialTargetId: runtimeConv.trialTargetId,
      signal: ctx.signal,
    },
  );
  const finishStatus = text(finishRes?.status) ?? (cancel ? 'cancelled' : 'unknown');

  if (cancel || finishStatus === 'cancelled') {
    const afterCancel = await ctx.adapter.readConversationSnapshot(
      beforeTarget,
      mode,
      live.conversationId ?? explicitCid,
      ctx.signal,
      { includeLegacyFallback: false },
    );
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: afterCancel.snapshot,
      conversationId: afterCancel.conversationId ?? explicitCid,
      activeMembers: afterCancel.activeMembers,
      summary: `已取消「${liveCard?.connectorKey ?? cardId}」授权请求，可继续通过对话调整方案`,
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { cardId, status: 'cancelled', cancelled: true },
      },
    });
  }

  if (
    finishStatus === 'pending' ||
    finishStatus === 'authorization_required' ||
    finishStatus === 'verification_failed' ||
    finishStatus === 'failed' ||
    finishStatus === 'expired'
  ) {
    const refreshed = await ctx.adapter.readConversationSnapshot(
      beforeTarget,
      mode,
      live.conversationId ?? explicitCid,
      ctx.signal,
      { includeLegacyFallback: false },
    );
    const statusHint =
      finishStatus === 'verification_failed' || finishStatus === 'failed'
        ? '第三方连接器授权校验未通过，请重新获取授权链接在浏览器完成授权后再试'
        : finishStatus === 'expired'
          ? '当前授权卡片已过期，请发消息让智能体重新发起连接器授权'
          : '尚未检测到浏览器端完成 OAuth 授权，请先打开授权链接完成登录授权后再点击确认';
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: refreshed.snapshot,
      conversationId: refreshed.conversationId ?? explicitCid,
      activeMembers: refreshed.activeMembers,
      summary: `[${beforeTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${beforeTarget.name}] ${statusHint}（状态：${finishStatus}）`,
      verification: {
        outcome: 'CONNECTOR_PENDING',
        evidence: { cardId, status: finishStatus, connected: false },
      },
    });
  }

  const isConfirmedConnected =
    finishStatus === 'connected' || finishStatus === 'authorized' || finishStatus === 'ready';
  const isApplying = finishStatus === 'applying';
  if (!isConfirmedConnected && !isApplying) {
    throw new CliError(
      'OUTCOME_UNKNOWN',
      `连接器授权确认返回了未知状态（${finishStatus}），请重新读取会话确认连接结果`,
      { cardId, status: finishStatus },
    );
  }

  // 确认连接后网关触发内置 bot-connector Routine 唤醒智能体，自动续等下一轮回复
  const leaderOrBotCid =
    beforeTarget.kind === 'bot' ? runtimeConv.conversationId : (live.conversationId ?? explicitCid);
  const waited = await ctx.adapter.waitTurn(beforeTarget, {
    mode,
    conversationId: leaderOrBotCid,
    timeoutSeconds: req.waitTimeoutSeconds,
    onProgress: createProgressHandler(ctx, targetId, mode, leaderOrBotCid),
    signal: ctx.signal,
  });

  const evaluated = await evaluateTurnOutcome(ctx, targetId, beforeTarget, mode, waited.snapshot);
  const observedCardStatus = waited.snapshot.connectorStatuses[cardId];
  const cardConfirmedInEvents =
    observedCardStatus === 'connected' ||
    observedCardStatus === 'authorized' ||
    observedCardStatus === 'ready';
  const turnFailedOrUnsettled =
    waited.snapshot.state === 'FAILED' ||
    waited.snapshot.state === 'RUNNING' ||
    waited.snapshot.state === 'UNKNOWN' ||
    waited.snapshot.state === 'WAITING_AUTH';

  // applying 状态下必须等同一张卡片在事件流中明确进入 connected/authorized/ready 且本轮未失败/未超时，才签发 AUTH_CONNECTED
  const verifiedConnected = isConfirmedConnected
    ? waited.snapshot.state !== 'FAILED' && waited.snapshot.state !== 'WAITING_AUTH'
    : cardConfirmedInEvents && !turnFailedOrUnsettled;
  const outcome: BotVerificationOutcome = verifiedConnected ? 'AUTH_CONNECTED' : 'CONNECTOR_PENDING';

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: evaluated.afterTarget,
    mode,
    snapshot: waited.snapshot,
    conversationId: waited.conversationId,
    activeMembers: waited.activeMembers,
    ...(!verifiedConnected && isApplying
      ? {
          summary: `[${beforeTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${beforeTarget.name}] 连接器授权仍在应用或待最终确认（当前状态：${observedCardStatus ?? finishStatus}，会话状态：${waited.snapshot.state}）`,
        }
      : evaluated.readbackFailedWarning
        ? {
            summary: `[${beforeTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${beforeTarget.name} | 设定调教模式] 授权已确认${evaluated.readbackFailedWarning}`,
          }
        : {}),
    verification: {
      outcome,
      ...(evaluated.verification?.configDiff ? { configDiff: evaluated.verification.configDiff } : {}),
      evidence: {
        cardId,
        status: observedCardStatus ?? finishStatus,
        connected: verifiedConnected,
        ...(typeof evaluated.verification?.evidence?.configReadbackVerified === 'boolean'
          ? { configReadbackVerified: evaluated.verification.evidence.configReadbackVerified }
          : {}),
      },
    },
  });
}

export async function executeTurnWait(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const currentTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const paramCid = text(params.conversationId)?.trim();
  const paramMsgId = (text(params.sentMessageId) ?? text(params.messageId))?.trim();
  const paramPreId = text(params.preSendLastEventId)?.trim();
  const paramBaselineVer =
    typeof params.baselineConfigVersion === 'number' ? params.baselineConfigVersion : undefined;
  const persistedTurn = existingFlow?.activeTurn?.mode === mode ? existingFlow.activeTurn : undefined;
  const activeTurn: PersistedActiveTurn | undefined =
    paramCid || paramMsgId || paramPreId
      ? {
          mode,
          ...((paramCid ?? persistedTurn?.conversationId)
            ? { conversationId: paramCid ?? persistedTurn?.conversationId }
            : {}),
          ...((paramMsgId ?? persistedTurn?.sentMessageId)
            ? { sentMessageId: paramMsgId ?? persistedTurn?.sentMessageId }
            : {}),
          ...((paramPreId ?? persistedTurn?.preSendLastEventId)
            ? { preSendLastEventId: paramPreId ?? persistedTurn?.preSendLastEventId }
            : {}),
          ...(typeof (paramBaselineVer ?? persistedTurn?.baselineConfigVersion) === 'number'
            ? { baselineConfigVersion: paramBaselineVer ?? persistedTurn?.baselineConfigVersion }
            : {}),
        }
      : persistedTurn;
  const explicitCid =
    activeTurn?.conversationId ??
    (mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId);

  const waited = await ctx.adapter.waitTurn(currentTarget, {
    mode,
    conversationId: explicitCid,
    ...(activeTurn?.sentMessageId || activeTurn?.preSendLastEventId
      ? {
          turnAnchor: {
            ...(activeTurn.preSendLastEventId ? { preSendLastEventId: activeTurn.preSendLastEventId } : {}),
            ...(activeTurn.sentMessageId ? { sentMessageId: activeTurn.sentMessageId } : {}),
          },
        }
      : {}),
    timeoutSeconds: req.waitTimeoutSeconds,
    onProgress: createProgressHandler(ctx, targetId, mode, explicitCid),
    signal: ctx.signal,
  });

  const evaluated = await evaluateTurnOutcome(ctx, targetId, currentTarget, mode, waited.snapshot);
  let configDiff = evaluated.verification?.configDiff;
  if (
    !configDiff &&
    mode === 'setup' &&
    typeof activeTurn?.baselineConfigVersion === 'number' &&
    waited.snapshot.state !== 'RUNNING' &&
    waited.snapshot.state !== 'UNKNOWN'
  ) {
    const afterVer =
      evaluated.afterTarget.kind === 'group'
        ? evaluated.afterTarget.group.version
        : evaluated.afterTarget.effectiveBot.version;
    if (typeof afterVer === 'number' && afterVer > activeTurn.baselineConfigVersion) {
      configDiff = {
        previousVersion: activeTurn.baselineConfigVersion,
        currentVersion: afterVer,
        changes: ['配置已在后台轮次执行期间更新并生效'],
        warnings: [],
      };
    }
  }

  const stillRunning = waited.snapshot.state === 'RUNNING' || waited.snapshot.state === 'UNKNOWN';

  // 若本轮续等的是小队成员变更后的指挥官分工复盘，收口时清理待办并按原 returnMode（如 trial）恢复模式
  const matchingRosterReview =
    mode === 'setup' &&
    existingFlow?.pendingRosterReview?.groupId === targetId &&
    existingFlow.pendingRosterReview.stage === 'PENDING_NOTIFY' &&
    (!existingFlow.pendingRosterReview.sentMessageId ||
      !activeTurn?.sentMessageId ||
      existingFlow.pendingRosterReview.sentMessageId === activeTurn.sentMessageId)
      ? existingFlow.pendingRosterReview
      : undefined;

  if (matchingRosterReview) {
    const reviewCompleted =
      (waited.snapshot.state === 'COMPLETED' && waited.snapshot.turnAssistantReplies.length > 0) ||
      waited.snapshot.state === 'WAITING_INPUT' ||
      waited.snapshot.state === 'WAITING_AUTH';
    const nextRosterReview = reviewCompleted
      ? null
      : waited.snapshot.state === 'FAILED'
        ? {
            ...matchingRosterReview,
            sentMessageId: undefined,
            preSendLastEventId: undefined,
          }
        : matchingRosterReview;

    const rosterEvidence = {
      ...(evaluated.verification?.evidence ?? {}),
      rosterReviewCompleted: reviewCompleted,
    };

    if (
      reviewCompleted &&
      waited.snapshot.state === 'COMPLETED' &&
      matchingRosterReview.returnMode === 'trial'
    ) {
      const reviewProjected = ctx.adapter.projectReceiptMessages(
        evaluated.afterTarget,
        'setup',
        waited.snapshot,
        true,
      );
      const flowWithSetupCid: PersistedBotFlow | undefined = existingFlow
        ? {
            ...existingFlow,
            ...(waited.conversationId ? { setupConversationId: waited.conversationId } : {}),
          }
        : undefined;
      const trialSnap = await ctx.adapter.readConversationSnapshot(
        evaluated.afterTarget,
        'trial',
        existingFlow?.trialConversationId,
        ctx.signal,
      );
      const diffText =
        configDiff && configDiff.changes.length > 0
          ? `配置已保存（v${configDiff.previousVersion} -> v${configDiff.currentVersion}）：${configDiff.changes.join('；')}`
          : '指挥官分工同步已完成';
      const statusSuffix = evaluated.readbackFailedWarning
        ? evaluated.readbackFailedWarning
        : '（配置已保存生效，当前仍在对话中使用，可直接继续发消息使用）';
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow: flowWithSetupCid,
        target: evaluated.afterTarget,
        mode: 'trial',
        snapshot: trialSnap.snapshot,
        conversationId: trialSnap.conversationId,
        conversationMode: 'trial',
        activeTurn: null,
        pendingRosterReview: null,
        activeMembers: trialSnap.activeMembers,
        includeSnapshotMessages: false,
        extraMessages: reviewProjected.messages,
        summary: `[指挥官小队 · ${evaluated.afterTarget.name} | 在对话中使用] ${diffText}${statusSuffix}`,
        verification: configDiff
          ? {
              outcome: 'CONFIG_SAVED',
              configDiff,
              evidence: rosterEvidence,
            }
          : {
              outcome: evaluated.verification?.outcome ?? 'QUERY_RESULT',
              evidence: rosterEvidence,
            },
      });
    }

    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: evaluated.afterTarget,
      mode,
      snapshot: waited.snapshot,
      conversationId: waited.conversationId,
      activeTurn: stillRunning ? activeTurn : null,
      pendingRosterReview: nextRosterReview,
      activeMembers: waited.activeMembers,
      ...(waited.snapshot.state === 'COMPLETED' && !reviewCompleted
        ? {
            summary: `[指挥官小队 · ${evaluated.afterTarget.name} | 设定调教模式] 成员已更新，尚未收到指挥官的分工复盘结果${evaluated.readbackFailedWarning ?? ''}`,
          }
        : evaluated.readbackFailedWarning
          ? {
              summary: `[指挥官小队 · ${evaluated.afterTarget.name} | 设定调教模式] 本轮续等已结束${evaluated.readbackFailedWarning}`,
            }
          : {}),
      verification: configDiff
        ? {
            outcome: 'CONFIG_SAVED',
            configDiff,
            evidence: rosterEvidence,
          }
        : {
            outcome: evaluated.verification?.outcome ?? 'QUERY_RESULT',
            evidence: rosterEvidence,
          },
    });
  }

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: evaluated.afterTarget,
    mode,
    snapshot: waited.snapshot,
    conversationId: waited.conversationId,
    activeTurn: stillRunning ? activeTurn : null,
    activeMembers: waited.activeMembers,
    ...(evaluated.readbackFailedWarning
      ? {
          summary: `[${evaluated.afterTarget.kind === 'group' ? '指挥官小队' : '智能体'} · ${evaluated.afterTarget.name} | 设定调教模式] 本轮续等已结束${evaluated.readbackFailedWarning}`,
        }
      : {}),
    ...(configDiff
      ? {
          verification: {
            outcome: 'CONFIG_SAVED',
            configDiff,
            ...(evaluated.verification?.evidence ? { evidence: evaluated.verification.evidence } : {}),
          },
        }
      : evaluated.verification
        ? { verification: evaluated.verification }
        : {}),
  });
}

export async function executeTurnStop(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const explicitCid =
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId;
  const memberBotId = text(object(req.input?.params).memberBotId);
  const stopped = await ctx.adapter.stopTurn(loaded, mode, {
    conversationId: explicitCid,
    memberBotId,
    signal: ctx.signal,
  });
  const snapshotCid =
    loaded.kind === 'group' && memberBotId && memberBotId !== loaded.leaderBotId
      ? explicitCid
      : stopped.conversationId;
  const refreshed = await ctx.adapter.readConversationSnapshot(loaded, mode, snapshotCid, ctx.signal);
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: loaded,
    mode,
    snapshot: refreshed.snapshot,
    conversationId: refreshed.conversationId ?? snapshotCid,
    activeTurn: null,
    activeMembers: refreshed.activeMembers,
    summary: `[${loaded.kind === 'group' ? '指挥官小队' : '智能体'} · ${loaded.name}] 已终止当前运行轮次`,
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: stopped,
    },
  });
}
