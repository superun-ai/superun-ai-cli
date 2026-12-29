/** 单智能体（bot_）与指挥官小队（grp_）底层网关差异透明抹平适配器。 */
import type { BotGroupRecord, BotManagementApi, BotRecord } from '../api/bot-management-api.js';
import { isBotId, isGroupId } from '../api/bot-management-api.js';
import type {
  BotAttachmentInput,
  BotConversationMode,
  BotConversationRecord,
  BotGatewayClient,
  BotMessagePayload,
  GatewayEvent,
} from '../transport/bot-gateway-client.js';
import { BotEventProjector, waitWithSseAndFallback, type ProjectedBotSnapshot } from './message-projector.js';
import type { BotDeliverable, BotReceiptMessage } from './contracts.js';
import { scrubInternalTokens } from './instance/skill-renderer.js';
import { CliError } from '../output/exit-codes.js';
import { object, text } from '../contracts/value.js';

export type LoadedFactoryTarget =
  | {
      kind: 'bot';
      targetId: string;
      name: string;
      workspaceId?: string | null;
      sessionId?: string;
      effectiveBot: BotRecord;
      bot: BotRecord;
      memberNames: Map<string, string>;
      members: Array<{ botId: string; name: string; description?: string }>;
    }
  | {
      kind: 'group';
      targetId: string;
      name: string;
      workspaceId?: string | null;
      sessionId?: string;
      leaderBotId: string;
      effectiveBot: BotRecord;
      group: BotGroupRecord;
      memberNames: Map<string, string>;
      members: Array<{ botId: string; name: string; description?: string }>;
    };

export type TargetConversationResult = {
  snapshot: ProjectedBotSnapshot;
  conversationId?: string;
  sentMessageId?: string;
  activeMembers?: Array<{ botId: string; name: string; status: string }>;
};

export function factoryWorkspaceUrl(endpoint: string, kind: 'bot' | 'group', targetId: string): string {
  const base = endpoint.replace(/\/+$/, '');
  const param = kind === 'bot' ? 'agent' : 'group';
  return `${base}/agent-factory/workspace?${param}=${encodeURIComponent(targetId)}&view=setup`;
}

function normalizeWorkspaceId(raw?: string | number | null): string | null | undefined {
  if (raw === null || raw === undefined || String(raw) === '0' || String(raw) === '') return null;
  return String(raw);
}

/** 提取脱敏后的实时工具执行动作摘要，不输出原始参数值与密钥。 */
export function summarizeToolActivities(events: GatewayEvent[]): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (
      ev.type !== 'agent.tool_use' &&
      ev.type !== 'agent.mcp_tool_use' &&
      ev.type !== 'agent.custom_tool_use'
    ) {
      continue;
    }
    const name = text(ev.name) ?? text(object(ev.tool).name) ?? '';
    if (!name) continue;
    let label: string;
    switch (name) {
      case 'bot_update_profile':
        label = '正在保存工作职责与角色设定';
        break;
      case 'bot_update_configuration':
        label = '正在更新智能体装备配置';
        break;
      case 'bot_inspect':
        label = '正在读取当前配置状态';
        break;
      case 'skill_save':
      case 'skill_remove':
        label = '正在更新自定义技能';
        break;
      case 'memory_remember':
      case 'memory_forget':
      case 'memory_configure':
        label = '正在整理长期记忆';
        break;
      case 'connector_authorize':
      case 'connector_connect':
      case 'connector_status':
        label = '正在检查外部连接器状态';
        break;
      case 'ask_question':
        label = '正在准备选项题卡';
        break;
      case 'send_message':
        label = '正在组织回复或协同派活';
        break;
      case 'web_search':
      case 'web_fetch':
        label = '正在检索网页信息';
        break;
      case 'read':
      case 'glob':
      case 'grep':
        label = '正在读取参考文件';
        break;
      case 'write':
      case 'edit':
        label = '正在编写产物文件';
        break;
      case 'bash':
        label = '正在云端沙箱执行任务';
        break;
      default:
        label = `正在调用能力 (${name.slice(0, 32)})`;
        break;
    }
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
      if (labels.length >= 3) break;
    }
  }
  return labels.reverse();
}

function emptyCompletedSnapshot(): ProjectedBotSnapshot {
  return {
    state: 'COMPLETED',
    runtimeStatus: 'idle',
    sessionStatus: 'idle',
    subagentStatus: 'idle',
    backgroundTaskRunning: false,
    messages: [],
    turnAssistantReplies: [],
    latestAssistantReply: null,
    pendingInteraction: null,
    pendingConnector: null,
    suggestions: [],
    botConversations: {},
    connectorStatuses: {},
    turnDisplayMessageIds: [],
    hasAnchoredTurn: false,
    lastEventId: null,
  };
}

function extractSentMessageId(sent: {
  message_id?: string;
  data?: Array<Record<string, unknown>>;
}): string | undefined {
  if (typeof sent.message_id === 'string' && sent.message_id) return sent.message_id;
  const user = sent.data?.find((event) => event.type === 'user.message');
  if (typeof user?.message_id === 'string' && user.message_id) return user.message_id;
  if (typeof user?.id === 'string' && user.id) return user.id;
  return undefined;
}

function extractSentConversationId(
  sent: { conversation_id?: string; data?: Array<Record<string, unknown>> },
  fallback?: string,
): string | undefined {
  if (typeof sent.conversation_id === 'string' && sent.conversation_id) return sent.conversation_id;
  const fromEvent = sent.data?.find(
    (event) => typeof event.conversation_id === 'string' && event.conversation_id,
  );
  return typeof fromEvent?.conversation_id === 'string' ? fromEvent.conversation_id : fallback;
}

function recordGroupConversations(
  events: GatewayEvent[],
  conversations = new Map<string, string>(),
): Map<string, string> {
  for (const event of events) {
    if (typeof event.bot_id === 'string' && typeof event.conversation_id === 'string') {
      conversations.set(event.bot_id, event.conversation_id);
    }
  }
  return conversations;
}

function leaderConversationIdFromEvents(events: GatewayEvent[], leaderBotId: string): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    const botId = typeof ev.bot_id === 'string' ? ev.bot_id : undefined;
    const cid = typeof ev.conversation_id === 'string' ? ev.conversation_id : undefined;
    if (cid && botId === leaderBotId) return cid;
  }
  return undefined;
}

/** @author xiuyu.yi */
export class BotTargetAdapter {
  constructor(
    readonly management: BotManagementApi,
    readonly gateway: BotGatewayClient,
  ) {}

  async loadTarget(targetId: string, options: { signal?: AbortSignal } = {}): Promise<LoadedFactoryTarget> {
    const mgmt = options.signal ? this.management.withSignal(options.signal) : this.management;
    if (isBotId(targetId)) {
      const bot = await mgmt.getBot(targetId);
      const name = scrubInternalTokens(bot.name || bot.config?.name || '') || '未命名智能体';
      const memberNames = new Map<string, string>([[bot.botId, name]]);
      return {
        kind: 'bot',
        targetId: bot.botId,
        name,
        workspaceId: normalizeWorkspaceId(bot.workspaceId),
        sessionId: bot.sessionId,
        effectiveBot: bot,
        bot,
        memberNames,
        members: [],
      };
    }
    if (isGroupId(targetId)) {
      const group = await mgmt.getGroup(targetId);
      const leaderBotId = group.leaderBotId;
      if (!leaderBotId || !isBotId(leaderBotId)) {
        throw new CliError('BUSINESS_ERROR', '指挥官小队缺少有效的指挥官配置');
      }
      const memberIds = group.memberBotIds ?? [];
      const [leaderBot, ...memberBots] = await Promise.all([
        mgmt.getBot(leaderBotId),
        ...memberIds.map((id) => mgmt.getBot(id).catch(() => undefined)),
      ]);
      const groupName = scrubInternalTokens(group.name || '') || '未命名指挥官小队';
      const memberNames = new Map<string, string>([[leaderBotId, `${groupName}（指挥官）`]]);
      const members: Array<{ botId: string; name: string; description?: string }> = [];
      memberIds.forEach((id, index) => {
        const record = memberBots[index];
        const mName = scrubInternalTokens(record?.name || record?.config?.name || '') || '成员智能体';
        const rawDesc = record?.description || record?.config?.description;
        const mDesc = rawDesc ? scrubInternalTokens(rawDesc) : undefined;
        memberNames.set(id, mName);
        members.push({
          botId: id,
          name: mName,
          ...(mDesc ? { description: mDesc } : {}),
        });
      });
      return {
        kind: 'group',
        targetId: group.groupId,
        name: groupName,
        workspaceId: normalizeWorkspaceId(group.workspaceId),
        sessionId: group.sessionId,
        leaderBotId,
        effectiveBot: leaderBot,
        group,
        memberNames,
        members,
      };
    }
    throw new CliError('INVALID_ARGUMENT', '目标 ID 必须以 bot_ 或 grp_ 开头（后接 32 位小写十六进制字符）');
  }

  async ensureBotConversation(
    botId: string,
    mode: BotConversationMode,
    explicitConversationId?: string,
    allowCreate = true,
    signal?: AbortSignal,
  ): Promise<{ conversationId: string; status?: string; legacyConversationId?: string } | undefined> {
    const trialTargetId = mode === 'trial' ? botId : undefined;
    if (explicitConversationId) {
      const conv = await this.gateway.getConversation(botId, explicitConversationId, trialTargetId, signal);
      return { conversationId: conv.id, status: conv.status };
    }
    const found = await this.gateway.findFirstConversation(botId, trialTargetId, signal);
    if (found.conversation?.id) {
      return {
        conversationId: found.conversation.id,
        status: found.conversation.status,
        ...(found.legacyConversationId ? { legacyConversationId: found.legacyConversationId } : {}),
      };
    }
    if (!allowCreate) {
      if (found.legacyConversationId) {
        return {
          conversationId: found.legacyConversationId,
          legacyConversationId: found.legacyConversationId,
        };
      }
      return undefined;
    }
    try {
      const created = await this.gateway.createConversation(botId, trialTargetId, {
        isDefault: mode === 'trial',
      });
      if (!created?.id) throw new CliError('PROTOCOL_ERROR', '创建智能体会话失败，未返回 conversationId');
      return {
        conversationId: created.id,
        status: created.status,
        ...(found.legacyConversationId ? { legacyConversationId: found.legacyConversationId } : {}),
      };
    } catch (error) {
      const recoverable =
        error instanceof CliError &&
        (error.code === 'OUTCOME_UNKNOWN' || object(error.details).httpStatus === 409);
      if (recoverable) {
        const recovered = await this.gateway
          .findFirstConversation(botId, trialTargetId, signal)
          .catch(() => undefined);
        if (recovered?.conversation?.id) {
          return {
            conversationId: recovered.conversation.id,
            status: recovered.conversation.status,
            ...(recovered.legacyConversationId
              ? { legacyConversationId: recovered.legacyConversationId }
              : {}),
          };
        }
      }
      throw error;
    }
  }

  private botHistoryLoader(botId: string, conversationId: string, trialTargetId?: string) {
    return async (after?: string, signal?: AbortSignal) => {
      const events = after
        ? await this.gateway.listBotEventsAfter(botId, conversationId, after, trialTargetId, signal)
        : await this.gateway
            .listBotEvents(botId, conversationId, { trialTargetId, limit: 50, order: 'desc', signal })
            .then((page) => [...page.data].reverse());
      const conv = await this.gateway.getConversation(botId, conversationId, trialTargetId, signal);
      return {
        status: conv.status,
        lastReplyEventId: conv.lastReplyEventId ?? (conv as Record<string, unknown>).last_reply_event_id,
        subagentStatus: conv.subagent_status,
        stopReason: conv.stop_reason,
        events,
      };
    };
  }

  private async scanOlderGroupConversations(
    groupId: string,
    initialNextPage: string | null | undefined,
    conversations: Map<string, string>,
    trialTargetId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    let olderPage = initialNextPage;
    const visited = new Set<string>();
    while (olderPage) {
      if (visited.has(olderPage)) throw new CliError('PROTOCOL_ERROR', '小队事件分页游标重复');
      visited.add(olderPage);
      const older = await this.gateway.listGroupEvents(groupId, {
        page: olderPage,
        trialTargetId,
        signal,
        limit: 100,
        order: 'desc',
      });
      for (const event of older.data) {
        if (
          typeof event.bot_id === 'string' &&
          typeof event.conversation_id === 'string' &&
          !conversations.has(event.bot_id)
        ) {
          conversations.set(event.bot_id, event.conversation_id);
        }
      }
      olderPage = older.next_page;
    }
  }

  private groupHistoryLoader(
    groupId: string,
    trialTargetId: string | undefined,
    onSessions?: (sessions: BotConversationRecord[]) => void,
  ) {
    const conversations = new Map<string, string>();
    let olderPage: string | null | undefined;
    return async (after?: string, signal?: AbortSignal) => {
      let events: GatewayEvent[];
      if (after) {
        events = await this.gateway.listGroupEventsAfter(groupId, after, trialTargetId, signal);
        if (olderPage === undefined && after !== 'ge_0') {
          const recent = await this.gateway.listGroupEvents(groupId, {
            trialTargetId,
            signal,
            limit: 50,
            order: 'desc',
          });
          recordGroupConversations([...recent.data].reverse(), conversations);
          olderPage = recent.next_page;
        } else if (after === 'ge_0') {
          olderPage = null;
        }
      } else {
        const recent = await this.gateway.listGroupEvents(groupId, {
          trialTargetId,
          signal,
          limit: 50,
          order: 'desc',
        });
        olderPage = recent.next_page;
        events = [...recent.data].reverse();
      }
      recordGroupConversations(events, conversations);
      const sessions = await this.gateway.groupSessions(groupId, conversations, trialTargetId, signal);
      onSessions?.(sessions);
      const confirmOlder = olderPage
        ? async () => {
            const pageToScan = olderPage;
            olderPage = null;
            await this.scanOlderGroupConversations(groupId, pageToScan, conversations, trialTargetId, signal);
          }
        : undefined;
      return { events, sessions, confirmOlder };
    };
  }

  private mapActiveMembers(
    target: LoadedFactoryTarget,
    sessions: BotConversationRecord[],
  ): Array<{ botId: string; name: string; status: string }> {
    return sessions.map((s) => {
      const botId = text(s.bot_id) ?? '';
      return {
        botId,
        name: target.memberNames.get(botId) ?? botId,
        status: s.status ?? 'idle',
      };
    });
  }

  /** 纯 REST 读取当前会话快照，不开长连接；只读旧历史仅生成展示消息，绝不暴露旧题卡或旧 OAuth 卡。 */
  async readConversationSnapshot(
    target: LoadedFactoryTarget,
    mode: BotConversationMode,
    explicitConversationId?: string,
    signal?: AbortSignal,
    options: { includeLegacyFallback?: boolean } = {},
  ): Promise<TargetConversationResult> {
    const includeLegacyFallback = options.includeLegacyFallback !== false;
    const trialTargetId = mode === 'trial' ? target.targetId : undefined;
    if (target.kind === 'bot') {
      const found = await this.ensureBotConversation(
        target.targetId,
        mode,
        explicitConversationId,
        false,
        signal,
      );
      if (!found) {
        return { snapshot: emptyCompletedSnapshot() };
      }
      const usingReadOnlyLegacy = found.legacyConversationId === found.conversationId;
      if (usingReadOnlyLegacy && !includeLegacyFallback) {
        return { snapshot: emptyCompletedSnapshot() };
      }
      const page = await this.gateway.listBotEvents(target.targetId, found.conversationId, {
        trialTargetId,
        limit: 50,
        order: 'desc',
        signal,
      });
      let events = [...page.data].reverse();
      let loadedFromLegacyFallback = false;
      if (
        includeLegacyFallback &&
        events.length === 0 &&
        found.legacyConversationId &&
        found.legacyConversationId !== found.conversationId
      ) {
        const legacyPage = await this.gateway
          .listBotEvents(target.targetId, found.legacyConversationId, {
            trialTargetId,
            limit: 50,
            order: 'desc',
            signal,
          })
          .catch(() => ({ data: [] as GatewayEvent[] }));
        if (legacyPage.data.length > 0) {
          events = [...legacyPage.data].reverse();
          loadedFromLegacyFallback = true;
        }
      }
      const projector = new BotEventProjector(false, false, { mode });
      for (const ev of events) projector.apply(ev);
      if (usingReadOnlyLegacy) {
        projector.setRuntimeStatus('idle');
        const snap = projector.snapshot();
        return {
          snapshot: {
            ...snap,
            messages: snap.messages.map((m) => ({ ...m, readOnlyLegacy: true })),
            state: 'COMPLETED',
            runtimeStatus: 'idle',
            sessionStatus: 'idle',
            subagentStatus: 'idle',
            backgroundTaskRunning: false,
            pendingInteraction: null,
            pendingConnector: null,
            suggestions: [],
          },
        };
      }
      const latest = await this.gateway.getConversation(
        target.targetId,
        found.conversationId,
        trialTargetId,
        signal,
      );
      projector.setRuntimeStatus(
        latest.status,
        latest.lastReplyEventId,
        latest.stop_reason,
        latest.subagent_status,
      );
      const rawSnap = projector.snapshot();
      const snapshot = loadedFromLegacyFallback
        ? {
            ...rawSnap,
            // 旧会话事件仅提供历史消息阅读上下文，标记只读来源并剥离旧未答题卡、OAuth 卡、可撤销记忆动作与旧建议
            messages: rawSnap.messages.map((m) => ({ ...m, readOnlyLegacy: true })),
            pendingInteraction: null,
            pendingConnector: null,
            suggestions: [],
            state:
              latest.status && latest.status !== 'idle' && latest.status !== 'terminated'
                ? ('RUNNING' as const)
                : ('COMPLETED' as const),
          }
        : rawSnap;
      return {
        snapshot,
        conversationId: found.conversationId,
      };
    }

    const page = await this.gateway.listGroupEvents(target.targetId, {
      trialTargetId,
      limit: 50,
      order: 'desc',
      signal,
    });
    const chronological = [...page.data].reverse();
    if (chronological.length === 0) {
      return { snapshot: emptyCompletedSnapshot() };
    }
    const conversations = recordGroupConversations(chronological);
    const sessions = await this.gateway.groupSessions(target.targetId, conversations, trialTargetId, signal);
    const projector = new BotEventProjector(true, false, { mode });
    for (const ev of chronological) projector.apply(ev);
    projector.setGroupSessions(sessions);
    const leaderCid =
      explicitConversationId ?? leaderConversationIdFromEvents(chronological, target.leaderBotId);
    return {
      snapshot: projector.snapshot(),
      ...(leaderCid ? { conversationId: leaderCid } : {}),
      activeMembers: this.mapActiveMembers(target, sessions),
    };
  }

  /** 发送消息或题卡答案，并进入 SSE 优先 + REST 增量对账等待。 */
  async sendPayloadAndWait(
    target: LoadedFactoryTarget,
    options: {
      mode: BotConversationMode;
      payload: BotMessagePayload;
      localFiles?: string[];
      conversationId?: string;
      questionTarget?: {
        botId: string;
        conversationId: string;
      };
      timeoutSeconds?: number;
      isInitialOpening?: boolean;
      onMessageAccepted?: (anchor: {
        conversationId?: string;
        sentMessageId?: string;
        preSendLastEventId?: string;
      }) => Promise<void>;
      onProgress?: (snapshot: ProjectedBotSnapshot, toolActivities?: string[]) => void;
      signal?: AbortSignal;
    },
  ): Promise<TargetConversationResult> {
    const trialTargetId = options.mode === 'trial' ? target.targetId : undefined;
    const attachments: BotAttachmentInput[] = [...(options.payload.attachments ?? [])];
    for (const localFile of options.localFiles ?? []) {
      this.gateway.assertNotCancelled(options.signal);
      const uploaded = await this.gateway.uploadFileToOss(
        localFile,
        target.kind === 'bot'
          ? { botId: target.targetId, trialTargetId, signal: options.signal }
          : { groupId: target.targetId, botId: target.leaderBotId, trialTargetId, signal: options.signal },
      );
      attachments.push({ file_id: uploaded.id });
    }
    this.gateway.assertNotCancelled(options.signal);
    const finalPayload: BotMessagePayload = {
      ...options.payload,
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    if (target.kind === 'bot') {
      const provisioned = await this.ensureBotConversation(
        target.targetId,
        options.mode,
        options.conversationId,
        true,
        options.signal,
      );
      if (!provisioned) throw new CliError('PROTOCOL_ERROR', '未能准备智能体会话');
      const preSendLastEventId = options.isInitialOpening
        ? 'be_0'
        : await this.latestBotEventId(target.targetId, provisioned.conversationId, trialTargetId);
      this.gateway.assertNotCancelled(options.signal);
      const sent = await this.gateway.sendMessage(
        target.targetId,
        provisioned.conversationId,
        finalPayload,
        trialTargetId,
        { signal: options.signal },
      );
      const conversationId = extractSentConversationId(sent, provisioned.conversationId)!;
      const sentMessageId = extractSentMessageId(sent);
      await options.onMessageAccepted?.({ conversationId, sentMessageId, preSendLastEventId });
      const snapshot = await this.waitWithToolPolling({
        target,
        mode: options.mode,
        conversationId,
        trialTargetId,
        timeoutSeconds: options.timeoutSeconds,
        expectRunning: true,
        turnAnchor: { preSendLastEventId, sentEvents: sent.data, sentMessageId },
        onProgress: options.onProgress,
        signal: options.signal,
      });
      return { snapshot, conversationId, sentMessageId };
    }

    const preSendLastEventId = options.isInitialOpening
      ? 'ge_0'
      : await this.latestGroupEventId(target.targetId, trialTargetId);
    this.gateway.assertNotCancelled(options.signal);

    let deliveryData: GatewayEvent[] | undefined;
    let conversationId: string | undefined;
    let sentMessageId: string | undefined;

    if (options.questionTarget?.botId && options.questionTarget?.conversationId) {
      // 对齐 @superun/bot 小队题卡作答协议：直接提交至出题成员/指挥官自身会话并携带 group_id，确保原会话待答题被精确消费
      const memberSent = await this.gateway.sendMessage(
        options.questionTarget.botId,
        options.questionTarget.conversationId,
        finalPayload,
        trialTargetId,
        { groupId: target.targetId, signal: options.signal },
      );
      deliveryData = memberSent.data;
      conversationId =
        options.questionTarget.botId === target.leaderBotId
          ? extractSentConversationId(memberSent, options.conversationId)
          : options.conversationId;
      sentMessageId = extractSentMessageId(memberSent);
    } else {
      const delivery = await this.gateway.sendGroupMessage(
        target.targetId,
        finalPayload,
        trialTargetId,
        options.signal,
      );
      const deliveryRec = delivery as Record<string, unknown>;
      deliveryData = delivery.data;
      conversationId = extractSentConversationId(
        delivery as { conversation_id?: string; data?: Array<Record<string, unknown>> },
        options.conversationId,
      );
      sentMessageId =
        extractSentMessageId(delivery as { message_id?: string; data?: Array<Record<string, unknown>> }) ??
        text(deliveryRec.id);
    }

    await options.onMessageAccepted?.({ conversationId, sentMessageId, preSendLastEventId });
    let latestSessions: BotConversationRecord[] = [];
    const snapshot = await this.waitWithToolPolling({
      target,
      mode: options.mode,
      conversationId,
      trialTargetId,
      timeoutSeconds: options.timeoutSeconds,
      expectRunning: true,
      turnAnchor: {
        preSendLastEventId,
        sentEvents: deliveryData,
        sentMessageId,
      },
      onGroupSessions: (s) => {
        latestSessions = s;
      },
      onProgress: options.onProgress,
      signal: options.signal,
    });
    return {
      snapshot,
      conversationId,
      sentMessageId,
      activeMembers: this.mapActiveMembers(target, latestSessions),
    };
  }

  /** 续等当前正在运行的轮次（支持绑定持久化轮次锚点）。 */
  async waitTurn(
    target: LoadedFactoryTarget,
    options: {
      mode: BotConversationMode;
      conversationId?: string;
      turnAnchor?: {
        preSendLastEventId?: string;
        sentMessageId?: string;
      };
      timeoutSeconds?: number;
      onProgress?: (snapshot: ProjectedBotSnapshot, toolActivities?: string[]) => void;
      signal?: AbortSignal;
    },
  ): Promise<TargetConversationResult> {
    const trialTargetId = options.mode === 'trial' ? target.targetId : undefined;
    if (target.kind === 'bot') {
      const found = await this.ensureBotConversation(
        target.targetId,
        options.mode,
        options.conversationId,
        false,
        options.signal,
      );
      if (!found || found.legacyConversationId === found.conversationId) {
        return { snapshot: emptyCompletedSnapshot() };
      }
      const snapshot = await this.waitWithToolPolling({
        target,
        mode: options.mode,
        conversationId: found.conversationId,
        trialTargetId,
        timeoutSeconds: options.timeoutSeconds,
        ...(options.turnAnchor ? { turnAnchor: options.turnAnchor } : {}),
        onProgress: options.onProgress,
        signal: options.signal,
      });
      return { snapshot, conversationId: found.conversationId };
    }

    let latestSessions: BotConversationRecord[] = [];
    const snapshot = await this.waitWithToolPolling({
      target,
      mode: options.mode,
      conversationId: options.conversationId,
      trialTargetId,
      timeoutSeconds: options.timeoutSeconds,
      ...(options.turnAnchor ? { turnAnchor: options.turnAnchor } : {}),
      onGroupSessions: (s) => {
        latestSessions = s;
      },
      onProgress: options.onProgress,
      signal: options.signal,
    });
    const leaderCid = options.conversationId ?? latestSessions.find((s) => s.leader)?.id;
    return {
      snapshot,
      ...(leaderCid ? { conversationId: leaderCid } : {}),
      activeMembers: this.mapActiveMembers(target, latestSessions),
    };
  }

  private async waitWithToolPolling(options: {
    target: LoadedFactoryTarget;
    mode: BotConversationMode;
    conversationId?: string;
    trialTargetId?: string;
    timeoutSeconds?: number;
    expectRunning?: boolean;
    turnAnchor?: {
      preSendLastEventId?: string;
      sentEvents?: GatewayEvent[];
      sentMessageId?: string;
    };
    onGroupSessions?: (sessions: BotConversationRecord[]) => void;
    onProgress?: (snapshot: ProjectedBotSnapshot, toolActivities?: string[]) => void;
    signal?: AbortSignal;
  }): Promise<ProjectedBotSnapshot> {
    const { target, mode, trialTargetId } = options;
    let lastToolPollAt = 0;
    let latestSnapshot: ProjectedBotSnapshot | undefined;
    let toolPollInFlight = false;

    const triggerToolPoll = (snap: ProjectedBotSnapshot) => {
      if (!options.onProgress || toolPollInFlight || snap.state !== 'RUNNING') return;
      const pollBotId = target.kind === 'bot' ? target.targetId : target.leaderBotId;
      const cid =
        options.conversationId ??
        snap.botConversations[pollBotId] ??
        (target.kind === 'group'
          ? mode === 'trial'
            ? 'default_conversation'
            : 'setup_conversation'
          : undefined);
      if (!cid) return;
      lastToolPollAt = Date.now();
      toolPollInFlight = true;
      void this.gateway
        .listRawConversationEvents(pollBotId, cid, {
          limit: 12,
          ...(target.kind === 'group' ? { groupId: target.targetId } : {}),
          trialTargetId,
          signal: options.signal,
        })
        .then((rawEvents) => {
          const activities = summarizeToolActivities(rawEvents);
          if (activities.length > 0 && latestSnapshot?.state === 'RUNNING') {
            options.onProgress?.(latestSnapshot, activities);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          toolPollInFlight = false;
        });
    };

    const reportProgress = (snapshot: ProjectedBotSnapshot) => {
      latestSnapshot = snapshot;
      options.onProgress?.(snapshot);
      if (Date.now() - lastToolPollAt >= 3500) {
        triggerToolPoll(snapshot);
      }
    };

    const interval = options.onProgress
      ? setInterval(() => {
          if (latestSnapshot && latestSnapshot.state === 'RUNNING') {
            triggerToolPoll(latestSnapshot);
          }
        }, 3500)
      : undefined;

    try {
      if (target.kind === 'bot') {
        const cid = options.conversationId!;
        return await waitWithSseAndFallback({
          gateway: this.gateway,
          streamPath: `/bots/${encodeURIComponent(target.targetId)}/conversations/${encodeURIComponent(cid)}/bot-stream`,
          loadHistory: this.botHistoryLoader(target.targetId, cid, trialTargetId),
          trialTargetId,
          timeoutSeconds: options.timeoutSeconds,
          mode,
          expectRunning: options.expectRunning,
          turnAnchor: options.turnAnchor,
          onProgress: reportProgress,
          signal: options.signal,
        });
      }

      return await waitWithSseAndFallback({
        gateway: this.gateway,
        streamPath: `/group/${encodeURIComponent(target.targetId)}/group-stream`,
        loadHistory: this.groupHistoryLoader(target.targetId, trialTargetId, options.onGroupSessions),
        trialTargetId,
        timeoutSeconds: options.timeoutSeconds,
        mode,
        expectRunning: options.expectRunning,
        perConversation: true,
        turnAnchor: options.turnAnchor,
        onProgress: reportProgress,
        signal: options.signal,
      });
    } finally {
      if (interval !== undefined) clearInterval(interval);
    }
  }

  /** 停止当前正在执行的会话（小队默认停指挥官，传 memberBotId 时定位该成员自身会话而非沿用指挥官 CID）。 */
  async stopTurn(
    target: LoadedFactoryTarget,
    mode: BotConversationMode,
    options: { conversationId?: string; memberBotId?: string; signal?: AbortSignal } = {},
  ): Promise<{ stoppedBotId: string; conversationId: string }> {
    const trialTargetId = mode === 'trial' ? target.targetId : undefined;
    if (target.kind === 'bot') {
      const found = await this.ensureBotConversation(
        target.targetId,
        mode,
        options.conversationId,
        false,
        options.signal,
      );
      if (!found || found.legacyConversationId === found.conversationId) {
        throw new CliError('BUSINESS_ERROR', '当前模式下尚无活跃会话可停止');
      }
      await this.gateway.stopConversation(target.targetId, found.conversationId, trialTargetId);
      return { stoppedBotId: target.targetId, conversationId: found.conversationId };
    }

    const targetBotId = options.memberBotId ?? target.leaderBotId;
    const isLeader = targetBotId === target.leaderBotId;
    let cid = isLeader ? options.conversationId : undefined;
    if (!cid) {
      const page = await this.gateway.listGroupEvents(target.targetId, {
        trialTargetId,
        limit: 50,
        order: 'desc',
        signal: options.signal,
      });
      const chronological = [...page.data].reverse();
      cid = leaderConversationIdFromEvents(chronological, targetBotId);
      if (!cid) {
        const conversations = recordGroupConversations(chronological);
        const sessions = await this.gateway
          .groupSessions(target.targetId, conversations, trialTargetId, options.signal)
          .catch(() => [] as BotConversationRecord[]);
        cid = sessions.find((s) => s.bot_id === targetBotId)?.id;
      }
    }
    if (!cid) {
      cid = mode === 'trial' ? 'default_conversation' : 'setup_conversation';
    }
    await this.gateway.stopConversation(targetBotId, cid, trialTargetId, target.targetId);
    return { stoppedBotId: targetBotId, conversationId: cid };
  }

  /** 定位用于连接器授权卡或云电脑访问的底层 botId 与 conversationId（支持小队成员发出的卡片）。 */
  async resolveRuntimeConversation(
    target: LoadedFactoryTarget,
    mode: BotConversationMode,
    explicitConversationId?: string,
    signal?: AbortSignal,
    cardSource?: { sourceBotId?: string; sourceConversationId?: string },
  ): Promise<{ botId: string; conversationId?: string; groupId?: string; trialTargetId?: string }> {
    const trialTargetId = mode === 'trial' ? target.targetId : undefined;
    if (target.kind === 'bot') {
      const found = await this.ensureBotConversation(
        target.targetId,
        mode,
        cardSource?.sourceConversationId ?? explicitConversationId,
        false,
        signal,
      );
      return {
        botId: target.targetId,
        conversationId:
          found && found.legacyConversationId !== found.conversationId ? found.conversationId : undefined,
        trialTargetId,
      };
    }
    const targetBotId = cardSource?.sourceBotId ?? target.leaderBotId;
    let cid =
      cardSource?.sourceConversationId ??
      (targetBotId === target.leaderBotId ? explicitConversationId : undefined);
    if (!cid) {
      const page = await this.gateway
        .listGroupEvents(target.targetId, { trialTargetId, limit: 50, order: 'desc', signal })
        .catch(() => ({ data: [] as GatewayEvent[] }));
      cid =
        leaderConversationIdFromEvents([...page.data].reverse(), targetBotId) ??
        (mode === 'trial' ? 'default_conversation' : 'setup_conversation');
    }
    return {
      botId: targetBotId,
      conversationId: cid,
      groupId: target.targetId,
      trialTargetId,
    };
  }

  /** 将快照消息映射为带发言成员姓名、记忆变更卡与真实云端交付物的标准回执结构。 */
  projectReceiptMessages(
    target: LoadedFactoryTarget,
    mode: BotConversationMode,
    snapshot: ProjectedBotSnapshot,
    onlyCurrentTurn = true,
  ): { messages: BotReceiptMessage[]; deliverables: BotDeliverable[] } {
    const source = mode === 'trial' ? ('superun_bot_trial' as const) : ('superun_bot_setup' as const);
    let rawList = snapshot.messages;
    if (onlyCurrentTurn && rawList.length > 0) {
      if (snapshot.hasAnchoredTurn) {
        // 优先使用投影器已按轮次锚点与 reply_to 核实的本轮展示消息 ID 集合，防止后续并发轮次（B 轮）覆盖当前锚定轮次（A 轮）
        const turnSet = new Set(snapshot.turnDisplayMessageIds);
        rawList = rawList.filter((m) => m.role !== 'user' && turnSet.has(m.id));
      } else {
        let lastUserIndex = -1;
        for (let i = rawList.length - 1; i >= 0; i--) {
          if (rawList[i]!.role === 'user') {
            lastUserIndex = i;
            break;
          }
        }
        if (lastUserIndex >= 0) {
          rawList = rawList.slice(lastUserIndex + 1);
        }
      }
    }

    const userFileIds = new Set<string>();
    for (const m of snapshot.messages) {
      if (m.role === 'user') {
        for (const att of m.attachments ?? []) {
          if (att.fileId) userFileIds.add(att.fileId);
        }
      }
    }

    const messages: BotReceiptMessage[] = [];
    const deliverables: BotDeliverable[] = [];
    const seenFiles = new Set<string>();

    for (const msg of rawList) {
      if (msg.role === 'user') continue;
      const senderId = msg.senderBotId ?? msg.botId;
      const senderName = senderId ? (target.memberNames.get(senderId) ?? senderId) : target.name;
      const toBotName = msg.toBotId ? (target.memberNames.get(msg.toBotId) ?? msg.toBotId) : undefined;

      if (msg.sharedMemory) {
        messages.push({
          id: `${msg.id}:memory`,
          source: msg.readOnlyLegacy ? 'system_notice' : source,
          role: 'memory_notice',
          ...(senderId ? { senderBotId: senderId } : {}),
          ...(target.kind === 'group' ? { senderName } : {}),
          text: `${msg.sharedMemory.operation === 'updated' ? '已更新' : '已记住'}共享偏好：${msg.sharedMemory.text}`,
          memoryCard: {
            cardId: msg.sharedMemory.cardId,
            operation: msg.sharedMemory.operation,
            text: msg.sharedMemory.text,
            canUndo: !msg.sharedMemory.undone && !msg.readOnlyLegacy,
          },
        });
      }

      if (msg.toBotId) {
        messages.push({
          id: msg.id,
          source,
          role: 'peer_notice',
          ...(senderId ? { senderBotId: senderId } : {}),
          senderName,
          toBotId: msg.toBotId,
          ...(toBotName ? { toBotName } : {}),
          text: msg.text.trim()
            ? `[${senderName} -> ${toBotName}] ${msg.text.trim()}`
            : `${senderName} 已将子任务派发给 ${toBotName}`,
        });
      } else if (msg.text.trim()) {
        messages.push({
          id: msg.id,
          source,
          role: 'assistant',
          ...(senderId ? { senderBotId: senderId } : {}),
          ...(target.kind === 'group' ? { senderName } : {}),
          text: msg.text.trim(),
        });
      }

      for (const att of msg.attachments ?? []) {
        if (att.fileId && !userFileIds.has(att.fileId) && !seenFiles.has(att.fileId)) {
          seenFiles.add(att.fileId);
          deliverables.push({
            fileId: att.fileId,
            ...(att.name ? { name: att.name } : {}),
            ...(att.mediaType ? { mediaType: att.mediaType } : {}),
            source: 'superun_cloud_sandbox',
            downloadAction: 'files.download',
          });
        }
      }
    }

    return { messages, deliverables };
  }

  /**
   * 对候选附件通过文件记录正向验真：
   * 1) 按游标翻页查找直至覆盖全部候选 ID（消除前 50 条截断漏检）；
   * 2) 必须具备明确的非用户生成来源（source / uploaded_by / created_by），拒绝无来源合成记录或用户上传件；
   * 3) 文件记录必须包含会话归属（conversation_id）且匹配当前会话（或当前小队本轮活跃成员会话），杜绝跨会话历史文件误判为本轮产物。
   */
  async verifySandboxDeliverables(
    target: LoadedFactoryTarget,
    mode: BotConversationMode,
    candidates: BotDeliverable[],
    allowedConversationIds?: ReadonlySet<string>,
  ): Promise<BotDeliverable[]> {
    if (candidates.length === 0) return [];
    if (!allowedConversationIds || allowedConversationIds.size === 0) return [];

    const trialTargetId = mode === 'trial' ? target.targetId : undefined;
    const botId = target.kind === 'bot' ? target.targetId : target.leaderBotId;
    const neededIds = new Set(candidates.map((c) => c.fileId));
    const verifiedMap = new Map<string, { name?: string; mediaType?: string }>();
    const rejectedIds = new Set<string>();

    let cursor: string | undefined;
    const visitedCursors = new Set<string>();
    for (let pageIdx = 0; ; pageIdx++) {
      if (pageIdx >= 5000) {
        throw new CliError(
          'PROTOCOL_ERROR',
          '交付物文件列表分页超出安全上限（>250,000 条），无法完成产物来源核实',
          {
            targetId: target.targetId,
            unresolvedFileIds: [...neededIds].filter((id) => !verifiedMap.has(id) && !rejectedIds.has(id)),
          },
        );
      }
      const fileRes = await this.gateway
        .listBotFiles(botId, {
          limit: 50,
          ...(cursor ? { cursor } : {}),
          ...(target.kind === 'group' ? { groupId: target.targetId } : {}),
          trialTargetId,
        })
        .catch(() => undefined);
      if (!fileRes || !Array.isArray(fileRes.data) || fileRes.data.length === 0) {
        break;
      }

      for (const entry of fileRes.data) {
        const rec = object(entry);
        const id = text(rec.id) ?? text(rec.file_id);
        if (!id || !neededIds.has(id) || verifiedMap.has(id) || rejectedIds.has(id)) continue;

        const uploadedBy = (text(rec.uploaded_by) ?? text(rec.uploadedBy) ?? '').toLowerCase();
        const createdBy = (text(rec.created_by) ?? text(rec.createdBy) ?? '').toLowerCase();
        const src = (text(rec.source) ?? '').toLowerCase();
        const fileCid = text(rec.conversation_id) ?? text(rec.conversationId);

        const isUserUpload =
          uploadedBy === 'user' ||
          createdBy === 'user' ||
          src === 'user' ||
          src === 'user_upload' ||
          src === 'upload';
        const hasPositiveAgentProvenance =
          Boolean(src && !isUserUpload) ||
          Boolean(uploadedBy && uploadedBy !== 'user') ||
          Boolean(createdBy && createdBy !== 'user');
        const matchesConversation = Boolean(fileCid && allowedConversationIds.has(fileCid));

        if (isUserUpload || !hasPositiveAgentProvenance || !matchesConversation) {
          rejectedIds.add(id);
          continue;
        }

        verifiedMap.set(id, {
          ...((text(rec.filename) ?? text(rec.name)) ? { name: text(rec.filename) ?? text(rec.name) } : {}),
          ...((text(rec.mime_type) ?? text(rec.mediaType))
            ? { mediaType: text(rec.mime_type) ?? text(rec.mediaType) }
            : {}),
        });
      }

      if ([...neededIds].every((id) => verifiedMap.has(id) || rejectedIds.has(id))) {
        break;
      }
      const next =
        typeof fileRes.next_cursor === 'string' && fileRes.next_cursor ? fileRes.next_cursor : undefined;
      if (!next || visitedCursors.has(next)) break;
      visitedCursors.add(next);
      cursor = next;
    }

    return candidates.flatMap((item) => {
      const meta = verifiedMap.get(item.fileId);
      if (!meta) return [];
      return [
        {
          ...item,
          ...(item.name ? {} : meta.name ? { name: meta.name } : {}),
          ...(item.mediaType ? {} : meta.mediaType ? { mediaType: meta.mediaType } : {}),
        },
      ];
    });
  }

  private async latestBotEventId(
    botId: string,
    conversationId: string,
    trialTargetId?: string,
  ): Promise<string> {
    const page = await this.gateway
      .listBotEvents(botId, conversationId, { trialTargetId, limit: 1, order: 'desc' })
      .catch((error) => {
        if (
          conversationId === 'setup_conversation' &&
          error instanceof CliError &&
          Number(error.details.httpStatus) === 404
        ) {
          return { data: [] as GatewayEvent[] };
        }
        throw error;
      });
    const id = page?.data[0]?.id;
    return typeof id === 'string' ? id : 'be_0';
  }

  private async latestGroupEventId(groupId: string, trialTargetId?: string): Promise<string> {
    const page = await this.gateway.listGroupEvents(groupId, { trialTargetId, limit: 1, order: 'desc' });
    const id = page?.data[0]?.id;
    return typeof id === 'string' ? id : 'ge_0';
  }
}
