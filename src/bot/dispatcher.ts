/** 智能体工厂统一流程动作总调度器（dispatchBotStep）。 */
import { isFactoryTargetId, type BotManagementApi } from '../api/bot-management-api.js';
import type { BotGatewayClient } from '../transport/bot-gateway-client.js';
import type { OutputWriter } from '../output/writer.js';
import { CliError } from '../output/exit-codes.js';
import type { BotActionRequest, BotFlowReceipt } from './contracts.js';
import { BotFlowStore, type PersistedBotFlow } from './flow-store.js';
import { BotTargetAdapter } from './target-adapter.js';
import type { BotExecutionContext } from './receipt-builder.js';
import {
  executeFactoryHome,
  executeTargetArchive,
  executeTargetCreate,
  executeTargetList,
  executeTargetOpen,
} from './executors/lifecycle-executor.js';
import {
  executeConnectorAuthorize,
  executeConnectorConfirm,
  executeQuestionAnswer,
  executeResetTrial,
  executeSendMessage,
  executeSwitchToSetup,
  executeSwitchToTrial,
  executeTurnStop,
  executeTurnWait,
} from './executors/conversation-executor.js';
import {
  executeCapabilityMenu,
  executeConfigPatch,
  executeGroupMembers,
  executeKbListOrUnbind,
  executeKbUploadAndBind,
  executeRoutineAction,
  executeSkillOrMemoryOrDesktopOrFiles,
} from './executors/capability-executor.js';
import { executeTemplatePublish, executeUsageQuery } from './executors/delivery-executor.js';
import { object, text } from '../contracts/value.js';

export async function createBotExecutionContext(options: {
  endpoint: string;
  locale: string;
  management: BotManagementApi;
  gateway: BotGatewayClient;
  output: OutputWriter;
  signal: AbortSignal;
  onToolActivity?: (activities: string[]) => void;
}): Promise<BotExecutionContext> {
  const userCode = await options.management.queryCurrentUserCode();
  const flowStore = await BotFlowStore.connect(options.endpoint, userCode);
  const adapter = new BotTargetAdapter(options.management, options.gateway);
  return {
    endpoint: options.endpoint,
    locale: options.locale,
    userCode,
    management: options.management,
    gateway: options.gateway,
    adapter,
    flowStore,
    output: options.output,
    signal: options.signal,
    onToolActivity: options.onToolActivity,
  };
}

function stripCrossTargetFlowState(
  existingFlow: PersistedBotFlow | undefined,
  resolvedTargetId: string,
  mode: 'setup' | 'trial',
): PersistedBotFlow | undefined {
  if (!existingFlow || !existingFlow.targetId || existingFlow.targetId === resolvedTargetId) {
    return existingFlow;
  }
  return {
    flowId: existingFlow.flowId,
    flowRevision: existingFlow.flowRevision,
    endpoint: existingFlow.endpoint,
    userCode: existingFlow.userCode,
    targetKind: existingFlow.targetKind,
    mode,
    updatedAt: existingFlow.updatedAt,
  };
}

function resolveTargetId(req: BotActionRequest, existingFlow: PersistedBotFlow | undefined): string {
  const explicitTargetId = req.targetId ?? text(object(req.input?.params).targetId)?.trim();
  if (explicitTargetId) {
    if (!isFactoryTargetId(explicitTargetId)) {
      throw new CliError('INVALID_ARGUMENT', 'targetId 必须是以 bot_ 或 grp_ 开头的 32 位十六进制标识');
    }
    return explicitTargetId;
  }
  if (existingFlow?.targetId && isFactoryTargetId(existingFlow.targetId)) {
    return existingFlow.targetId;
  }
  throw new CliError(
    'INVALID_ARGUMENT',
    `执行动作 ${req.action} 需要先选定智能体（bot_...）或指挥官小队（grp_...），请传入 targetId 或有效的 flowId`,
  );
}

export async function dispatchBotStep(
  ctx: BotExecutionContext,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const existingFlow = req.flowId ? await ctx.flowStore.loadFlow(req.flowId) : undefined;
  if (req.flowId && !existingFlow) {
    throw new CliError('INVALID_ARGUMENT', `未找到流程恢复记录 ${req.flowId}，请重新打开目标或进入工厂大厅`);
  }
  const flowId = existingFlow?.flowId ?? ctx.flowStore.newFlowId();

  const explicitReqTargetId = req.targetId ?? text(object(req.input?.params).targetId)?.trim();
  const initialMode = req.mode ?? existingFlow?.mode ?? 'setup';
  // 若显式切换到了不同的 targetId，清空旧对象的会话与卡片锚点，但保留 flowRevision 以维持并发 CAS 保护
  const effectiveFlow: PersistedBotFlow | undefined = explicitReqTargetId
    ? stripCrossTargetFlowState(existingFlow, explicitReqTargetId, req.mode ?? 'setup')
    : existingFlow;

  const mode = req.mode ?? effectiveFlow?.mode ?? initialMode;
  ctx.currentAction = req.action;
  ctx.currentParams = object(req.input?.params);
  ctx.lastLoadedTarget = undefined;
  ctx.lastSavedFlow = undefined;
  ctx.lastResolvedSyncPolicy = undefined;
  ctx.lastResolvedExplicitInstall = undefined;

  switch (req.action) {
    case 'factory.home':
      return executeFactoryHome(ctx, flowId, existingFlow);
    case 'target.list':
      return executeTargetList(ctx, flowId, req, existingFlow);
    case 'target.create':
      return executeTargetCreate(ctx, flowId, effectiveFlow, req);
    case 'target.open': {
      let openFlow = effectiveFlow;
      let tid: string;
      const explicitTid = req.targetId ?? text(object(req.input?.params).targetId)?.trim();
      if (!explicitTid && (req.input?.selected?.length || req.input?.revision)) {
        const consumed = await ctx.flowStore.consumeLocalChoice({
          flowId,
          expectedKeyPrefix: 'target.list',
          providedRevision: req.input?.revision,
        });
        openFlow = consumed.updatedFlow;
        const rawPick = req.input?.selected?.[0]?.trim() ?? '';
        const items = consumed.card.items ?? [];
        let pickedId: string | undefined;
        if (/^opt_\d+$/.test(rawPick)) {
          pickedId = items[Number(rawPick.slice(4))]?.id;
        } else if (/^[1-9]\d*$/.test(rawPick)) {
          pickedId = items[Number(rawPick) - 1]?.id;
        } else {
          pickedId = items.find((item) => item.id === rawPick)?.id;
        }
        if (!pickedId || !isFactoryTargetId(pickedId)) {
          throw new CliError('INVALID_ARGUMENT', `无效的列表选择项：${rawPick || '(空)'}`);
        }
        tid = pickedId;
      } else {
        tid = resolveTargetId(req, openFlow);
      }
      const isolatedFlow = stripCrossTargetFlowState(openFlow, tid, req.mode ?? openFlow?.mode ?? 'setup');
      return executeTargetOpen(ctx, flowId, isolatedFlow, tid, req.mode ?? isolatedFlow?.mode ?? 'setup');
    }
    case 'target.archive': {
      const tid = resolveTargetId(req, effectiveFlow);
      const params = object(req.input?.params);
      return executeTargetArchive(ctx, flowId, tid, params.archived !== false, effectiveFlow);
    }
    case 'setup.send': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeSendMessage(ctx, flowId, effectiveFlow, tid, 'setup', req);
    }
    case 'trial.send': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeSendMessage(ctx, flowId, effectiveFlow, tid, 'trial', req);
    }
    case 'trial.start': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeSwitchToTrial(ctx, flowId, effectiveFlow, tid);
    }
    case 'trial.reset': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeResetTrial(ctx, flowId, effectiveFlow, tid);
    }
    case 'setup.switch': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeSwitchToSetup(ctx, flowId, effectiveFlow, tid);
    }
    case 'question.answer': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeQuestionAnswer(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'connector.authorize': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeConnectorAuthorize(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'connector.confirm': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeConnectorConfirm(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'turn.wait': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeTurnWait(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'turn.stop': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeTurnStop(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'capability.menu': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeCapabilityMenu(ctx, flowId, effectiveFlow, tid, mode);
    }
    case 'config.patch': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeConfigPatch(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'group.members': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeGroupMembers(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'kb.upload_and_bind': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeKbUploadAndBind(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'kb.list':
    case 'kb.unbind': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeKbListOrUnbind(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'routine.save':
    case 'routine.list':
    case 'routine.toggle':
    case 'routine.delete': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeRoutineAction(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'skill.upload':
    case 'skill.download':
    case 'skill.inspect':
    case 'memory.list':
    case 'memory.delete':
    case 'memory.undo':
    case 'desktop.inspect':
    case 'files.list':
    case 'files.download': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeSkillOrMemoryOrDesktopOrFiles(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'template.publish': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeTemplatePublish(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    case 'usage.query': {
      const tid = resolveTargetId(req, effectiveFlow);
      return executeUsageQuery(ctx, flowId, effectiveFlow, tid, mode, req);
    }
    default: {
      const exhaustive: never = req.action;
      throw new CliError('INVALID_ARGUMENT', `不支持的动作标识：${String(exhaustive)}`);
    }
  }
}
