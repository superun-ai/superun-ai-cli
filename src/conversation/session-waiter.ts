/** 增量快照轮询，并定期刷新会话级事实。@author xiuyu.yi */
import { setTimeout as delay } from 'node:timers/promises';
import type { SessionView, NodePipeline } from '../contracts/node-wire.js';
import type { CreationResult } from '../contracts/cli-output.js';
import type { ConversationApi } from '../api/conversation-api.js';
import type { AgentCommandApi } from '../api/agent-command-api.js';
import { latestPrimaryAgentMessage } from './insufficient-credits.js';
import { currentRound, roundContainingMessage, roundMessage } from './round-selector.js';
import { pendingAutomaticTools } from '../auto-tools/registry.js';
import { replyReadLogs } from '../auto-tools/read-logs.js';
import { CliError } from '../output/exit-codes.js';
import { pendingTool } from '../interactions/context.js';
import type { StyleWaitTarget } from '../interactions/parsers/style-selection.js';
import { readyStyleChoices } from '../interactions/parsers/style-selection.js';
import { submittedTaskProgress } from './task-progress.js';

function hasReadyStylePreview(result: CreationResult, styleTarget?: StyleWaitTarget): boolean {
  return (
    result.state === 'RUNNING' &&
    !!result.cursor?.branchAnchor &&
    (!styleTarget ||
      styleTarget.choiceIds.every((id) => result.choices?.some((choice) => choice.choiceId === id))) &&
    readyStyleChoices(result.choices ?? []).length > 0
  );
}

/** 和 Glow 一样：网站搬家读站轮结束后，服务端要过一会儿才自动交接并开第一版，先接着查约一分钟。 */
const SITE_CLONE_HANDOFF_GRACE_MS = 60_000;

/** 搬家项目这一轮结束了，但第一版方案还没出来：可能正在交接，也可能是 Agent 停下来等用户。 */
function awaitingSiteCloneHandoff(view: SessionView, result: CreationResult): boolean {
  return (
    result.state === 'COMPLETED' &&
    String(view.extra.siteClone) === '1' &&
    String(view.extra.hasSelectedStyle) !== '1' &&
    !view.session.pendingBranch &&
    !result.choices?.length
  );
}

export type WaitOptions = {
  /** 跨越扫描和自动修复消息轮次，始终跟进同一次扫描。 */
  reviewId?: string;
  timeout?: number;
  interval?: number;
  messageId?: string;
  progressRevision?: string;
  /** 写请求返回的消息须先进入轮次模型，避免把旧规划当作本次结果。 */
  requiredMessageId?: string;
  /** 重试复用原消息 ID，子任务回报可能只存在于主线消息列表。 */
  waitForRetry?: boolean;
  /** 排队响应没有新消息 ID 时，仍须等到旧轮次发生切换。 */
  previousMessageId?: string;
  submittedInteractionId?: string;
  styleTarget?: StyleWaitTarget;
  /** 默认 true；只读查询等待时设为 false，避免自动提交 ReadLogs 工具回复写请求。 */
  allowAutoTools?: boolean;
};

export function applySnapshot(view: SessionView, pipeline: NodePipeline): SessionView {
  const messages = new Map(view.pipeline.messages.map((message) => [message.messageId, message]));
  for (const message of pipeline.messages) messages.set(message.messageId, message);
  // 单消息快照可以更新已知主线消息。新消息的分桶由带主线列表的响应确认。
  const lanes = pipeline.lanes ?? view.pipeline.lanes;
  let rounds = [...(view.pipeline.render?.rounds ?? [])];
  const upsertRound = (round: (typeof rounds)[number]) => {
    const index = rounds.findIndex((item) => item.roundId === round.roundId);
    // 刷新旧轮不能把它移到最终回执后面；新轮才按 BFF 时间戳插入。
    if (index >= 0) rounds[index] = round;
    else rounds = [...rounds, round].sort((a, b) => a.time.timestamp - b.time.timestamp);
  };
  if (pipeline.render)
    for (const round of pipeline.render.rounds) {
      upsertRound(round);
    }
  const update = pipeline.roundPatch;
  if (update) {
    const { patch } = update;
    const previous = rounds.find((round) => round.roundId === update.roundId);
    if (patch.operation === 'upsert-round' && patch.round) upsertRound(patch.round);
    else if (previous) {
      const merged = {
        ...previous,
        ...(patch.agentItems ? { agentItems: patch.agentItems } : {}),
        ...(patch.userItems ? { userItems: patch.userItems } : {}),
        status: patch.status ?? previous.status,
        meta: patch.meta ?? previous.meta,
        activity: patch.activity ?? previous.activity,
        time: patch.time ?? previous.time,
      };
      rounds = rounds.map((round) => (round.roundId === update.roundId ? merged : round));
    }
  }
  const last = [...pipeline.messages].sort((a, b) => a.createdAt - b.createdAt).at(-1);
  return {
    ...view,
    session: {
      ...view.session,
      status: last?.sessionStatus ?? view.session.status,
      errorType: last?.sessionErrorType ?? view.session.errorType,
    },
    pipeline: {
      ...view.pipeline,
      ...pipeline,
      pollingHint: pipeline.pollingHint,
      roundPatch: pipeline.roundPatch,
      ...(lanes && {
        lanes: {
          ...lanes,
          chain: {
            ...lanes.chain,
            messages: lanes.chain.messages.map((message) => messages.get(message.messageId) ?? message),
          },
        },
      }),
      messages: [...messages.values()],
      render: { ...view.pipeline.render, rounds },
    },
  };
}

export class SessionWaiter {
  constructor(
    private readonly dependencies: {
      conversation: ConversationApi;
      command: AgentCommandApi;
      load: (sessionId: string) => Promise<SessionView>;
      inspect: (
        view: SessionView,
        styleTarget?: StyleWaitTarget,
        reviewId?: string,
      ) => Promise<CreationResult>;
      /** 只展示过程，不结束等待，也不参与整体状态判断。 */
      onProgress?: (result: CreationResult) => void;
      /** 独立展示执行过程，最后一拍与本地超时也不能漏掉。 */
      onExecution?: (result: CreationResult) => void;
      signal?: AbortSignal;
    },
  ) {}

  async wait(
    sessionId: string,
    options: WaitOptions = {},
    initialView?: SessionView,
  ): Promise<CreationResult> {
    const deadline =
      options.timeout === undefined ? Number.POSITIVE_INFINITY : Date.now() + options.timeout * 1000;
    let view = initialView ?? (await this.dependencies.load(sessionId)),
      lastRefresh = Date.now();
    let etag: string | undefined,
      target: string | undefined = options.messageId,
      unchanged = 0;
    const replied = new Set<string>(),
      messages = new Map<string, CreationResult['messages'][number]>();
    const progress = new Map<string, CreationResult['progress'][number]>();
    let progressRevision = options.progressRevision;
    let reviewId = options.reviewId;
    let responseObserved = !options.requiredMessageId && !options.previousMessageId;
    let siteCloneEndedAt: number | undefined;
    const inspect = async (): Promise<CreationResult> => {
      if (!responseObserved) {
        const latestMessageId = roundMessage(view, currentRound(view))?.messageId;
        const seenRetry =
          options.waitForRetry &&
          view.pipeline.messages.some(
            (message) => message.sessionId === sessionId && message.messageId === options.requiredMessageId,
          );
        responseObserved = options.requiredMessageId
          ? seenRetry ||
            Boolean(roundContainingMessage(view, options.requiredMessageId)) ||
            (view.pipeline.render?.rounds ?? []).some((round) =>
              [...round.userItems, ...round.agentItems].some(
                (item) => (item.source?.messageId ?? item.payload.messageId) === options.requiredMessageId,
              ),
            )
          : !!latestMessageId && latestMessageId !== options.previousMessageId;
      }
      const hasPendingTool = (view.pipeline.render?.rounds ?? []).some((round) =>
        round.agentItems.some(pendingTool),
      );
      const terminalRound = ['failed', 'interrupted'].includes(currentRound(view)?.status ?? '');
      if (
        !responseObserved &&
        // 已取得本次请求 ID 时，旧失败轮或旧问题都不能冒充本次结果。
        (options.requiredMessageId ||
          (!hasPendingTool &&
            !terminalRound &&
            ![-1, 2].includes(view.session.status) &&
            !view.session.errorType))
      )
        return {
          state: 'RUNNING',
          sessionId,
          messageId: options.requiredMessageId,
          messages: [],
          progress: [],
          interactions: [],
          taskProgress: submittedTaskProgress(
            sessionId,
            options.requiredMessageId ?? options.previousMessageId ?? sessionId,
          ),
        };
      const result = await this.dependencies.inspect(view, options.styleTarget, reviewId);
      reviewId ??= result.securityReview?.reviewId;
      return result;
    };
    while (true) {
      if (this.dependencies.signal?.aborted)
        throw new CliError('INTERRUPTED', '已停止本地等待，远端任务继续运行', {
          sessionId,
          messageId: target,
        });
      if (options.allowAutoTools !== false) {
        for (const tool of pendingAutomaticTools(view)) {
          if (
            !replied.has(tool.key) &&
            pendingAutomaticTools(view).some((active) => active.key === tool.key)
          ) {
            await replyReadLogs(this.dependencies.command, sessionId, tool.toolId);
            replied.add(tool.key);
            view = await this.dependencies.load(sessionId);
          }
        }
      }
      let result = await inspect();
      const suppressSubmitted = (value: CreationResult): CreationResult => {
        if (!options.submittedInteractionId || value.state !== 'NEEDS_INPUT') return value;
        const interactions = value.interactions.filter(
          (item) => item.interactionId !== options.submittedInteractionId,
        );
        return { ...value, interactions, state: interactions.length ? 'NEEDS_INPUT' : 'RUNNING' };
      };
      result = suppressSubmitted(result);
      if (
        !['RUNNING', 'QUEUED'].includes(result.state) ||
        hasReadyStylePreview(result, options.styleTarget)
      ) {
        // 终态、交互或单个风格就绪时重读全量，防止漏掉新轮或服务端刚完成的交接。
        view = await this.dependencies.load(sessionId);
        result = suppressSubmitted(await inspect());
      }
      if (awaitingSiteCloneHandoff(view, result)) {
        siteCloneEndedAt ??= Date.now();
        if (Date.now() - siteCloneEndedAt < SITE_CLONE_HANDOFF_GRACE_MS)
          result = { ...result, state: 'RUNNING' };
      } else siteCloneEndedAt = undefined;
      for (const item of result.messages) messages.set(item.id, item);
      for (const item of result.progress) progress.set(item.id, item);
      if (result.taskProgress) {
        result.taskProgress.changed = result.taskProgress.revision !== progressRevision;
        result.cursor = { ...result.cursor, progressRevision: result.taskProgress.revision };
      }
      this.dependencies.onExecution?.(result);
      // 单个方案可预览就交还进度，调用方按 QUERY_STYLES 继续查询，不停止远端生成。
      if (!['RUNNING', 'QUEUED'].includes(result.state) || hasReadyStylePreview(result, options.styleTarget))
        return {
          ...result,
          messages: [...messages.values()],
          progress: [...progress.values()],
          cursor: { ...result.cursor, etag },
        };
      if (Date.now() >= deadline)
        return {
          ...result,
          ...(options.requiredMessageId && !result.messageId ? { messageId: options.requiredMessageId } : {}),
          messages: [...messages.values()],
          progress: [...progress.values()],
          waitTimedOut: true,
          cursor: { ...result.cursor, etag },
        };
      if (result.taskProgress && this.dependencies.onProgress) {
        this.dependencies.onProgress(result);
        progressRevision = result.taskProgress.revision;
      }
      const hint = view.pipeline.pollingHint;
      const interval = Math.max(
        reviewId ? 5000 : 0,
        (options.interval ?? 0) * 1000,
        hint?.nextPollAfterMs ?? (unchanged ? 5000 : 2000),
      );
      try {
        await delay(Math.min(Math.max(interval, 100), deadline - Date.now()), undefined, {
          signal: this.dependencies.signal,
        });
      } catch {
        throw new CliError('INTERRUPTED', '已停止本地等待，远端任务继续运行', {
          sessionId,
          messageId: target,
        });
      }
      const latestMessage = options.waitForRetry
        ? latestPrimaryAgentMessage(view)?.messageId
        : roundMessage(view, currentRound(view))?.messageId;
      if (responseObserved && latestMessage && latestMessage !== target) {
        target = latestMessage;
        etag = undefined;
      }
      if (
        !responseObserved ||
        result.stateConfirmation ||
        !target ||
        options.styleTarget ||
        view.session.pendingBranch ||
        Date.now() - lastRefresh >= 10_000
      ) {
        view = await this.dependencies.load(sessionId);
        lastRefresh = Date.now();
        etag = undefined;
      } else {
        const snapshot = await this.dependencies.conversation.snapshot(
          sessionId,
          target,
          hint?.bypassIfNoneMatch ? undefined : etag,
        );
        etag = snapshot.etag;
        if (snapshot.pipeline) {
          view = applySnapshot(view, snapshot.pipeline);
          unchanged = 0;
        } else unchanged++;
      }
    }
  }
}
