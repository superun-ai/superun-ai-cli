/** 智能体工厂 SSE 帧解析、事件投影与有限时长等待协调器。 */
import { setTimeout as delay } from 'node:timers/promises';
import type {
  BotConversationMode,
  BotGatewayClient,
  BotConversationRecord,
  GatewayEvent,
} from '../transport/bot-gateway-client.js';
import { object, text } from '../contracts/value.js';
import { CliError } from '../output/exit-codes.js';
import { isHiddenSetupDirectiveText } from './setup-protocol.js';

export type BotQuestionItem = {
  question: string;
  options: string[];
  multiSelect?: boolean;
  allowOther: boolean;
};

export type BotPendingQuestion = {
  type: 'question';
  questionId: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  allowOther: boolean;
  isOpeningQuestion?: boolean;
  sourceBotId?: string;
  sourceConversationId?: string;
  replyToMessageId?: string;
  eventId?: string;
  questions: BotQuestionItem[];
};

export type BotPendingConnector = {
  type: 'connector';
  cardId: string;
  connectorKey: string;
  status: string;
  actionId?: string;
  expiresAt?: string;
  sourceBotId?: string;
  sourceConversationId?: string;
  replyToMessageId?: string;
  eventId?: string;
};

export type BotSuggestion = {
  label: string;
  action: 'send' | 'prefill' | 'upload';
  text: string;
};

export type BotSharedMemoryCard = {
  cardId: string;
  operation: 'created' | 'updated';
  text: string;
  undone: boolean;
  sourceConversationId?: string;
};

export type ProjectedMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  complete: boolean;
  hiddenSetupTrigger?: boolean;
  readOnlyLegacy?: boolean;
  botId?: string;
  senderBotId?: string;
  toBotId?: string;
  replyToMessageId?: string;
  attachments?: Array<{ type: string; fileId?: string; name?: string; mediaType?: string }>;
  questionId?: string;
  questionAnswers?: string[][];
  questionSkipped?: boolean;
  suggestions?: BotSuggestion[];
  sharedMemory?: BotSharedMemoryCard;
};

export type BotTurnState = 'UNKNOWN' | 'RUNNING' | 'WAITING_INPUT' | 'WAITING_AUTH' | 'COMPLETED' | 'FAILED';

export type ProjectedBotSnapshot = {
  state: BotTurnState;
  runtimeStatus: string;
  sessionStatus: string;
  subagentStatus: string;
  backgroundTaskRunning: boolean;
  messages: ProjectedMessage[];
  turnAssistantReplies: string[];
  latestAssistantReply: string | null;
  pendingInteraction: BotPendingQuestion | null;
  pendingConnector: BotPendingConnector | null;
  suggestions: BotSuggestion[];
  botConversations: Record<string, string>;
  connectorStatuses: Record<string, string>;
  turnDisplayMessageIds: string[];
  hasAnchoredTurn: boolean;
  lastEventId: string | null;
  failureReason?: string;
};

const DIRECTIVE_BLOCK_RE = /(?:^|\r?\n)<glow-setup-directive>[\s\S]*?(?:<\/glow-setup-directive>|$)/g;
const CONTEXT_BLOCK_RE = /(?:^|\r?\n)<glow-setup-context>[\s\S]*?(?:<\/glow-setup-context>|$)/g;
const SUGGESTIONS_FENCE_RE =
  /(?:^|\r?\n)[ \t]*```[ \t]*glow-setup-suggestions[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/gi;
const OPENING_ANSWER_RE =
  /(?:^|\r?\n)<glow-setup-context>\r?\nOpening question answered: ([\w-]+)\r?\n<\/glow-setup-context>[ \t]*$/;

export function openingFreeTextQuestionId(raw: string): string | undefined {
  return OPENING_ANSWER_RE.exec(raw)?.[1];
}

export function stripSetupProtocolTags(raw: string): {
  cleanText: string;
  fencedSuggestions: BotSuggestion[];
} {
  const fencedSuggestions: BotSuggestion[] = [];
  for (const match of raw.matchAll(SUGGESTIONS_FENCE_RE)) {
    const rawJson = match[1];
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson.trim().replace(/,\s*([\]}])/g, '$1'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          const action = rec.action === 'prefill' || rec.action === 'upload' ? rec.action : 'send';
          const value = typeof rec.text === 'string' && rec.text.trim() ? rec.text.trim() : label;
          if (label && value && fencedSuggestions.length < 3) {
            fencedSuggestions.push({ label, action, text: value });
          }
        }
      }
    } catch {
      /* 忽略非法建议块。 */
    }
  }
  const cleanText = raw
    .replace(DIRECTIVE_BLOCK_RE, '')
    .replace(CONTEXT_BLOCK_RE, '')
    .replace(SUGGESTIONS_FENCE_RE, '')
    .trim();
  return { cleanText, fencedSuggestions };
}

export async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<{ event: GatewayEvent; id?: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) return;
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const frame = parseSseBlock(block);
        if (!frame || frame.data === '[DONE]') continue;
        let payload: unknown;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          continue;
        }
        if (!payload || typeof payload !== 'object') continue;
        const event = payload as GatewayEvent;
        if (frame.name === 'error' || event.type === 'error') {
          const err = event.error as { message?: string; type?: string } | undefined;
          throw new CliError('BUSINESS_ERROR', err?.message || '智能体事件流返回错误', {
            errorType: err?.type,
          });
        }
        if (typeof event.type === 'string') {
          yield { event, id: frame.id };
        }
      }
      if (done) break;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
  }
}

function parseSseBlock(block: string): { name: string; id?: string; data: string } | undefined {
  let name = '';
  let id: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const idx = line.indexOf(':');
    const field = idx < 0 ? line : line.slice(0, idx);
    const val = idx < 0 ? '' : line.slice(idx + 1).replace(/^ /, '');
    if (field === 'event') name = val;
    else if (field === 'id') id = val;
    else if (field === 'data') dataLines.push(val);
  }
  return dataLines.length > 0 ? { name, id, data: dataLines.join('\n') } : undefined;
}

function extractTextAndAttachments(content: unknown): {
  rawText: string;
  attachments: Array<{ type: string; fileId?: string; name?: string; mediaType?: string }>;
} {
  if (!Array.isArray(content)) return { rawText: '', attachments: [] };
  const texts: string[] = [];
  const attachments: Array<{ type: string; fileId?: string; name?: string; mediaType?: string }> = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if ((rec.type === 'text' || rec.type === undefined) && typeof rec.text === 'string') {
      texts.push(rec.text);
    } else if (rec.type === 'image' || rec.type === 'document') {
      const source = object(rec.source);
      attachments.push({
        type: String(rec.type),
        ...(typeof source.file_id === 'string' ? { fileId: source.file_id } : {}),
        ...(typeof rec.title === 'string' ? { name: rec.title } : {}),
        ...(typeof source?.media_type === 'string' ? { mediaType: source.media_type } : {}),
      });
    }
  }
  return { rawText: texts.join('\n'), attachments };
}

function parseSuggestionsField(value: unknown): BotSuggestion[] {
  if (!Array.isArray(value)) return [];
  const out: BotSuggestion[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const action = rec.action === 'prefill' || rec.action === 'upload' ? rec.action : 'send';
    const text = typeof rec.text === 'string' && rec.text.trim() ? rec.text.trim() : label;
    if (label && text && out.length < 3) out.push({ label, action, text });
  }
  return out;
}

type StatusUpdate = { key: string; status: string };

const KNOWN_RUNTIME_STATUSES = new Set(['running', 'rescheduling', 'idle', 'terminated']);

/**
 * 统一解析运行状态帧：网关对外下发 bot.session_status / bot.subagent_status，
 * 同时兼容上游 session.status_* 事件。小队按 conversation 维度独立记录。
 */
function parseStatusEvent(event: GatewayEvent, perConversation: boolean): StatusUpdate | undefined {
  const conversationKey = (): string => {
    if (!perConversation) return '_';
    if (typeof event.conversation_id === 'string' && event.conversation_id) return event.conversation_id;
    if (typeof event.bot_id === 'string' && event.bot_id) return `bot:${event.bot_id}`;
    return '_';
  };
  switch (event.type) {
    case 'session.status_running':
    case 'session.thread_status_running':
      return { key: conversationKey(), status: 'running' };
    case 'session.status_rescheduled':
      return { key: conversationKey(), status: 'rescheduling' };
    case 'session.status_idle':
    case 'session.thread_status_idle':
      return { key: conversationKey(), status: 'idle' };
    case 'session.status_terminated':
    case 'session.thread_status_terminated':
      return { key: conversationKey(), status: 'terminated' };
    case 'bot.session_status': {
      const status = typeof event.status === 'string' ? event.status : '';
      return KNOWN_RUNTIME_STATUSES.has(status) ? { key: conversationKey(), status } : undefined;
    }
    case 'bot.subagent_status': {
      const active = typeof event.active_count === 'number' ? event.active_count : undefined;
      const status = active === 0 ? 'idle' : (text(event.status) ?? 'unknown');
      return { key: `sub:${conversationKey()}`, status };
    }
    default:
      return undefined;
  }
}

function aggregateStatus(statuses: Map<string, string>): string {
  const values = [...statuses.values()];
  if (values.includes('running')) return 'running';
  if (values.includes('rescheduling')) return 'rescheduling';
  if (values.length > 0 && values.every((v) => v === 'terminated')) return 'terminated';
  if (values.some((v) => v !== 'idle' && v !== 'terminated')) return 'unknown';
  return 'idle';
}

/** @author xiuyu.yi */
export class BotEventProjector {
  private readonly messages = new Map<string, ProjectedMessage>();
  private readonly questions = new Map<string, BotPendingQuestion>();
  private readonly answeredQuestions = new Set<string>();
  private readonly connectors = new Map<string, BotPendingConnector>();
  private readonly statuses = new Map<string, string>();
  private readonly botConversations = new Map<string, string>();
  private leaderConversationId?: string;
  private failed = false;
  private failureReason?: string;
  private applyStopReason(status: string, reason: unknown) {
    if (status !== 'idle' && status !== 'terminated') return;
    const type = text(object(reason).type);
    if (type === 'insufficient_balance' || type === 'retries_exhausted') {
      this.failed = true;
      this.failureReason = type;
    }
    if (status === 'terminated' || type === 'interrupted' || this.failed) this.awaitingReply = false;
  }
  private awaitingReply: boolean;
  private readonly mode: BotConversationMode;
  private readonly pinnedTurn: boolean;
  private pinnedTurnReached = false;
  private afterPinnedTurnForeignUser = false;
  private hasUserTurn: boolean;
  private hasRealUserMessage = false;
  private turnEpoch = 0;
  private readonly questionEpochs = new Map<string, number>();
  private readonly connectorEpochs = new Map<string, number>();
  private readonly turnMessageIds = new Set<string>();
  private readonly qualifiedTurnReplies = new Set<string>();
  private readonly turnDisplayMessageIds = new Set<string>();
  private readonly replyEvents = new Set<string>();
  private firstReplyWindowSequence?: bigint;
  private readonly expectedReplies = new Map<string, string>();
  private lastEventId: string | null = null;

  /** perConversation=true 用于小队：指挥官与成员各自状态独立记录，任一运行中即整队运行中。 */
  constructor(
    private readonly perConversation = false,
    expectReply = false,
    options: {
      mode?: BotConversationMode;
      pinnedTurnUserIds?: Iterable<string>;
    } = {},
  ) {
    this.awaitingReply = expectReply;
    this.mode = options.mode ?? 'setup';
    const pinned = [...(options.pinnedTurnUserIds ?? [])].filter(Boolean);
    this.pinnedTurn = pinned.length > 0;
    this.hasUserTurn = this.pinnedTurn || expectReply;
    for (const id of pinned) this.turnMessageIds.add(id);
  }

  /** REST 返回的会话状态（仅单智能体提供）。 */
  setRuntimeStatus(
    status?: string,
    lastReplyEventId?: unknown,
    stopReason?: unknown,
    subagentStatus?: unknown,
  ): void {
    if (!status) return;
    this.statuses.set('_', status);
    this.applyStopReason(status, stopReason);
    if (typeof subagentStatus === 'string') this.statuses.set('sub:_', subagentStatus);
    if (typeof lastReplyEventId === 'string') this.expectedReplies.set('_', lastReplyEventId);
    if (status === 'terminated' || object(stopReason).type === 'interrupted') {
      this.awaitingReply = false;
      this.expectedReplies.delete('_');
    }
  }

  setGroupSessions(sessions: BotConversationRecord[]) {
    const previous = new Map(this.statuses);
    this.statuses.clear();
    for (const session of sessions) {
      if (typeof session.bot_id === 'string' && session.bot_id && session.id) {
        this.botConversations.set(session.bot_id, session.id);
      }
      const status = session.status === 'unknown' ? previous.get(session.id) : session.status;
      this.statuses.set(session.id, status ?? 'unknown');
      if (session.status === 'unknown' && previous.has('sub:' + session.id))
        this.statuses.set('sub:' + session.id, previous.get('sub:' + session.id)!);
      if (session.leader) {
        this.leaderConversationId = session.id;
        this.applyStopReason(session.status ?? 'unknown', session.stop_reason);
      }
      if (typeof session.subagent_status === 'string')
        this.statuses.set('sub:' + session.id, session.subagent_status);
    }
  }

  private get runtimeStatus(): string {
    if (this.failed) return 'failed';
    return this.statuses.size > 0 ? aggregateStatus(this.statuses) : 'unknown';
  }

  private get sessionStatus(): string {
    if (this.failed) return 'failed';
    const primary = new Map<string, string>();
    for (const [key, value] of this.statuses) {
      if (!key.startsWith('sub:')) primary.set(key, value);
    }
    return primary.size > 0 ? aggregateStatus(primary) : 'unknown';
  }

  private get subagentStatus(): string {
    const subs = new Map<string, string>();
    for (const [key, value] of this.statuses) {
      if (key.startsWith('sub:')) subs.set(key, value);
    }
    return subs.size > 0 ? aggregateStatus(subs) : 'idle';
  }

  apply(event: GatewayEvent, streamEventId?: string): void {
    const eid = streamEventId ?? (typeof event.id === 'string' ? event.id : undefined);
    if (eid) this.lastEventId = eid;
    const eventBotId = text(event.bot_id) ?? text(event.sender_bot_id) ?? text(event.botId);
    const eventConvId = text(event.conversation_id) ?? text(event.conversationId);
    if (eventBotId && eventConvId) {
      this.botConversations.set(eventBotId, eventConvId);
    }
    if (this.firstReplyWindowSequence === undefined && eid && /^be_\d+$/.test(eid)) {
      this.firstReplyWindowSequence = BigInt(eid.slice(3));
    }

    const statusUpdate = parseStatusEvent(event, this.perConversation);
    if (statusUpdate) {
      this.statuses.set(statusUpdate.key, statusUpdate.status);
      const primary =
        event.type !== 'bot.subagent_status' &&
        (!this.perConversation || statusUpdate.key === this.leaderConversationId);
      if (primary) {
        if (statusUpdate.status === 'running') {
          this.failed = false;
          this.failureReason = undefined;
        }
        this.applyStopReason(statusUpdate.status, event.stop_reason);
        const convObj = object(event.conversation);
        const replyId = text(convObj.lastReplyEventId) ?? text(convObj.last_reply_event_id);
        if (replyId && !this.perConversation) this.expectedReplies.set(statusUpdate.key, replyId);
        if (statusUpdate.status === 'terminated' || object(event.stop_reason).type === 'interrupted')
          this.expectedReplies.delete(statusUpdate.key);
      }
      return;
    }
    if (event.type === 'error') {
      if (!this.afterPinnedTurnForeignUser) {
        this.failed = true;
      }
      return;
    }

    if (event.type === 'event_delta') {
      const id = typeof event.event_id === 'string' ? event.event_id : '';
      const delta = event.delta as { content?: { text?: string } } | undefined;
      if (!id || !delta?.content?.text) return;
      const existing = this.messages.get(id);
      if (existing?.complete) return;
      if ((!this.pinnedTurn || this.pinnedTurnReached) && !this.afterPinnedTurnForeignUser) {
        this.turnDisplayMessageIds.add(id);
      }
      this.messages.set(id, {
        id,
        role: 'assistant',
        text: (existing?.text ?? '') + delta.content.text,
        complete: false,
      });
      return;
    }

    if (
      event.type === 'bot.question' &&
      typeof event.question_id === 'string' &&
      typeof event.question === 'string'
    ) {
      const qid = event.question_id;
      const cardReplyTo = text(event.reply_to_message_id) ?? text(event.replyToMessageId);
      const belongsToTurn = this.belongsToActiveOrPinnedTurn(cardReplyTo);
      this.questionEpochs.set(qid, belongsToTurn ? this.turnEpoch : -1);
      const options = Array.isArray(event.options)
        ? event.options.filter((v): v is string => typeof v === 'string')
        : [];
      const resolveAllowOther = (raw: unknown, optCount: number): boolean => {
        if (typeof raw === 'boolean') return raw;
        return optCount === 0;
      };
      const multiSelect = Boolean(event.multi_select ?? event.multiSelect);
      const allowOther = resolveAllowOther(event.allow_other ?? event.allowOther, options.length);
      const rawQuestions = Array.isArray(event.questions) ? event.questions : [];
      const parsedItems: BotQuestionItem[] = rawQuestions.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const rec = entry as Record<string, unknown>;
        if (typeof rec.question !== 'string' || !rec.question.trim()) return [];
        const itemOptions = Array.isArray(rec.options)
          ? rec.options.filter((v): v is string => typeof v === 'string')
          : [];
        return [
          {
            question: rec.question,
            options: itemOptions,
            ...(rec.multi_select || rec.multiSelect ? { multiSelect: true } : {}),
            allowOther: resolveAllowOther(rec.allow_other ?? rec.allowOther, itemOptions.length),
          },
        ];
      });
      this.questions.set(qid, {
        type: 'question',
        questionId: qid,
        question: event.question,
        options,
        ...(multiSelect ? { multiSelect: true } : {}),
        allowOther,
        ...(!this.hasRealUserMessage ? { isOpeningQuestion: true } : {}),
        ...(eventBotId ? { sourceBotId: eventBotId } : {}),
        ...(eventConvId ? { sourceConversationId: eventConvId } : {}),
        ...(cardReplyTo ? { replyToMessageId: cardReplyTo } : {}),
        ...(eid ? { eventId: eid } : {}),
        questions:
          parsedItems.length > 0
            ? parsedItems
            : [
                {
                  question: event.question,
                  options,
                  ...(multiSelect ? { multiSelect: true } : {}),
                  allowOther,
                },
              ],
      });
      return;
    }

    if (
      event.type === 'bot.connector' &&
      typeof event.card_id === 'string' &&
      typeof event.connector_key === 'string' &&
      typeof event.status === 'string'
    ) {
      const cardReplyTo = text(event.reply_to_message_id) ?? text(event.replyToMessageId);
      const belongsToTurn = this.belongsToActiveOrPinnedTurn(cardReplyTo);
      this.connectorEpochs.set(event.card_id, belongsToTurn ? this.turnEpoch : -1);
      const prev = this.connectors.get(event.card_id);
      const sourceBotId = eventBotId ?? prev?.sourceBotId;
      const sourceConversationId = eventConvId ?? prev?.sourceConversationId;
      this.connectors.set(event.card_id, {
        type: 'connector',
        cardId: event.card_id,
        connectorKey: event.connector_key,
        status: event.status,
        ...(typeof event.action_id === 'string' ? { actionId: event.action_id } : {}),
        ...(typeof event.expires_at === 'string' ? { expiresAt: event.expires_at } : {}),
        ...(sourceBotId ? { sourceBotId } : {}),
        ...(sourceConversationId ? { sourceConversationId } : {}),
        ...(cardReplyTo
          ? { replyToMessageId: cardReplyTo }
          : prev?.replyToMessageId
            ? { replyToMessageId: prev.replyToMessageId }
            : {}),
        ...(eid ? { eventId: eid } : {}),
      });
      return;
    }

    if (['user.message', 'bot.message', 'agent.message'].includes(event.type)) {
      const id =
        typeof event.message_id === 'string' && event.message_id
          ? event.message_id
          : typeof event.id === 'string'
            ? event.id
            : '';
      if (!id) return;
      const role: 'user' | 'assistant' = event.type === 'user.message' ? 'user' : 'assistant';
      const replyToMessageId = text(event.reply_to_message_id) ?? text(event.replyToMessageId);
      if (role === 'user') {
        const matchesPinned =
          this.pinnedTurn &&
          (this.turnMessageIds.has(id) || (eid !== undefined && this.turnMessageIds.has(eid)));
        if (!this.pinnedTurn) {
          this.hasUserTurn = true;
          this.turnEpoch++;
          this.turnMessageIds.clear();
          this.turnMessageIds.add(id);
          if (eid) this.turnMessageIds.add(eid);
          this.qualifiedTurnReplies.clear();
          this.turnDisplayMessageIds.clear();
          this.failed = false;
          this.failureReason = undefined;
          this.awaitingReply = true;
        } else if (matchesPinned) {
          this.hasUserTurn = true;
          this.afterPinnedTurnForeignUser = false;
          if (!this.pinnedTurnReached) {
            this.pinnedTurnReached = true;
            this.turnEpoch++;
          }
          this.turnMessageIds.add(id);
          if (eid) this.turnMessageIds.add(eid);
          this.failed = false;
          this.failureReason = undefined;
          if (this.qualifiedTurnReplies.size === 0) this.awaitingReply = true;
        } else if (this.pinnedTurn && this.pinnedTurnReached) {
          this.afterPinnedTurnForeignUser = true;
        }
      } else {
        if (eid) this.replyEvents.add(eid);
        const belongsToActiveTurn = this.belongsToActiveOrPinnedTurn(replyToMessageId);
        if (replyToMessageId && this.hasUserTurn && belongsToActiveTurn) {
          this.turnMessageIds.add(id);
          if (eid) this.turnMessageIds.add(eid);
        }
        if (belongsToActiveTurn) {
          this.turnDisplayMessageIds.add(id);
          if (!event.to_bot_id) {
            this.awaitingReply = false;
            this.qualifiedTurnReplies.add(id);
          }
        }
      }
      const { rawText, attachments } = extractTextAndAttachments(event.content);
      const hiddenSetupTrigger =
        role === 'user' && this.mode === 'setup' && isHiddenSetupDirectiveText(rawText);
      if (role === 'user' && !hiddenSetupTrigger) {
        this.hasRealUserMessage = true;
      }
      const inferredQuestionId =
        role === 'user' && this.mode === 'setup' ? openingFreeTextQuestionId(rawText) : undefined;
      const { cleanText, fencedSuggestions } =
        this.mode === 'setup'
          ? stripSetupProtocolTags(rawText)
          : { cleanText: rawText, fencedSuggestions: [] };
      const structuredSuggestions = parseSuggestionsField(event.suggestions);
      const suggestions = structuredSuggestions.length > 0 ? structuredSuggestions : fencedSuggestions;
      const questionId =
        (typeof event.question_id === 'string' && event.question_id ? event.question_id : undefined) ??
        inferredQuestionId;
      if (role === 'user' && questionId) {
        this.answeredQuestions.add(questionId);
      }
      let sharedMemory: BotSharedMemoryCard | undefined;
      if (this.mode === 'setup' && event.shared_memory && typeof event.shared_memory === 'object') {
        const sm = object(event.shared_memory);
        const cardId = text(sm.card_id) ?? text(sm.cardId);
        const smText = text(sm.text) ?? '';
        const op = sm.operation === 'updated' ? 'updated' : 'created';
        if (cardId && smText) {
          sharedMemory = {
            cardId,
            operation: op,
            text: smText,
            undone: sm.undone === true,
            ...(eventConvId ? { sourceConversationId: eventConvId } : {}),
          };
        }
      }
      this.messages.set(id, {
        id,
        role,
        text: cleanText,
        complete: true,
        ...(hiddenSetupTrigger ? { hiddenSetupTrigger: true } : {}),
        ...(typeof event.bot_id === 'string' ? { botId: event.bot_id } : {}),
        ...(typeof event.sender_bot_id === 'string' ? { senderBotId: event.sender_bot_id } : {}),
        ...(typeof event.to_bot_id === 'string' ? { toBotId: event.to_bot_id } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(questionId ? { questionId } : {}),
        ...(event.question_skipped === true ? { questionSkipped: true } : {}),
        ...(suggestions.length > 0 ? { suggestions } : {}),
        ...(sharedMemory ? { sharedMemory } : {}),
      });
    }
  }

  private belongsToActiveOrPinnedTurn(replyToMessageId?: string): boolean {
    if (this.pinnedTurn && !this.pinnedTurnReached) {
      return Boolean(replyToMessageId && this.turnMessageIds.has(replyToMessageId));
    }
    if (replyToMessageId) {
      return !this.hasUserTurn || this.turnMessageIds.has(replyToMessageId);
    }
    return !this.afterPinnedTurnForeignUser;
  }

  hasQualifiedReply(): boolean {
    return this.qualifiedTurnReplies.size > 0;
  }

  currentState() {
    let pendingInteraction: BotPendingQuestion | null = null;
    for (const [qid, q] of this.questions) {
      if (!this.answeredQuestions.has(qid) && this.questionEpochs.get(qid) === this.turnEpoch) {
        pendingInteraction = q;
      }
    }
    let pendingConnector: BotPendingConnector | null = null;
    const now = Date.now();
    for (const card of this.connectors.values()) {
      if (this.connectorEpochs.get(card.cardId) !== this.turnEpoch) continue;
      if (card.expiresAt) {
        const expiresMs = Date.parse(card.expiresAt);
        if (Number.isFinite(expiresMs) && expiresMs <= now) continue;
      }
      if (
        card.status === 'authorization_required' ||
        card.status === 'pending' ||
        card.status === 'awaiting_authorization' ||
        card.status === 'required'
      ) {
        pendingConnector = card;
      }
    }

    let state: BotTurnState;
    const runtimeStatus = this.runtimeStatus;
    const sessionStatus = this.sessionStatus;
    const subagentStatus = this.subagentStatus;
    const backgroundTaskRunning =
      (sessionStatus === 'idle' || sessionStatus === 'terminated') &&
      (subagentStatus === 'running' || subagentStatus === 'rescheduling');
    if (this.failed) state = 'FAILED';
    else if (pendingInteraction) state = 'WAITING_INPUT';
    else if (pendingConnector) state = 'WAITING_AUTH';
    else if (runtimeStatus === 'unknown') state = 'UNKNOWN';
    else if (runtimeStatus !== 'idle' && runtimeStatus !== 'terminated') state = 'RUNNING';
    else if (
      this.awaitingReply ||
      [...this.expectedReplies.values()].some((id) => {
        if (this.replyEvents.has(id)) return false;
        return (
          this.firstReplyWindowSequence === undefined ||
          !/^be_\d+$/.test(id) ||
          BigInt(id.slice(3)) >= this.firstReplyWindowSequence
        );
      })
    )
      state = 'RUNNING';
    else state = 'COMPLETED';

    return {
      state,
      runtimeStatus,
      sessionStatus,
      subagentStatus,
      backgroundTaskRunning,
      pendingInteraction,
      pendingConnector,
    };
  }

  snapshot(): ProjectedBotSnapshot {
    const allMessages = [...this.messages.values()].filter((m) => !m.hiddenSetupTrigger);
    const messages = allMessages.filter(
      (m) => m.text.length > 0 || (m.attachments?.length ?? 0) > 0 || Boolean(m.sharedMemory),
    );
    const turnReplyMessages = allMessages.filter(
      (m) =>
        m.role === 'assistant' &&
        !m.toBotId &&
        m.complete &&
        this.qualifiedTurnReplies.has(m.id) &&
        (m.text.length > 0 ||
          (m.attachments?.length ?? 0) > 0 ||
          (m.suggestions?.length ?? 0) > 0 ||
          Boolean(m.sharedMemory)),
    );
    const turnAssistantReplies = turnReplyMessages.map((m) => m.text.trim()).filter((t) => t.length > 0);
    const latestAssistantReply = turnAssistantReplies.length > 0 ? turnAssistantReplies.join('\n\n') : null;
    const suggestions = turnReplyMessages.at(-1)?.suggestions ?? [];

    const {
      state,
      runtimeStatus,
      sessionStatus,
      subagentStatus,
      backgroundTaskRunning,
      pendingInteraction,
      pendingConnector,
    } = this.currentState();
    return {
      state,
      runtimeStatus,
      sessionStatus,
      subagentStatus,
      backgroundTaskRunning,
      messages,
      turnAssistantReplies,
      latestAssistantReply,
      pendingInteraction,
      pendingConnector,
      suggestions,
      botConversations: Object.fromEntries(this.botConversations),
      connectorStatuses: Object.fromEntries([...this.connectors.entries()].map(([k, v]) => [k, v.status])),
      turnDisplayMessageIds: [...this.turnDisplayMessageIds],
      hasAnchoredTurn: this.hasUserTurn,
      lastEventId: this.lastEventId,
      ...(this.failed && this.failureReason ? { failureReason: this.failureReason } : {}),
    };
  }
}

export type BotTurnAnchor = {
  preSendLastEventId?: string;
  sentEvents?: GatewayEvent[];
  sentMessageId?: string;
};

function interrupted(): CliError {
  return new CliError('INTERRUPTED', '已停止本地等待，远端智能体任务不受影响');
}

type HistoryPage = {
  status?: string;
  lastReplyEventId?: unknown;
  stopReason?: unknown;
  subagentStatus?: unknown;
  sessions?: BotConversationRecord[];
  confirmOlder?: () => Promise<void>;
  events: GatewayEvent[];
};

function parseEventSequence(id?: string): { prefix: string; seq: bigint } | undefined {
  if (!id) return undefined;
  const match = /^(be|ge)_(\d+)$/.exec(id);
  if (!match) return undefined;
  return { prefix: match[1]!, seq: BigInt(match[2]!) };
}

/** 历史、增量分页、SSE 订阅和断流重连协调器；不传 timeoutSeconds 时持续自动重连续等直至完成。 */
export async function waitWithSseAndFallback(options: {
  gateway: BotGatewayClient;
  streamPath: string;
  loadHistory: (after?: string, signal?: AbortSignal) => Promise<HistoryPage>;
  trialTargetId?: string;
  timeoutSeconds?: number;
  mode?: BotConversationMode;
  expectRunning?: boolean;
  turnAnchor?: BotTurnAnchor;
  perConversation?: boolean;
  onProgress?: (snapshot: ProjectedBotSnapshot) => void;
  deadlineSignal?: AbortSignal;
  signal?: AbortSignal;
}): Promise<ProjectedBotSnapshot> {
  const userReceipt = options.turnAnchor?.sentEvents?.find((event) => event.type === 'user.message');
  const sentId = options.turnAnchor?.sentMessageId || text(userReceipt?.message_id);
  const sentEventId = text(userReceipt?.id);
  const sentEventSeq = parseEventSequence(sentEventId);
  const pinnedIds = [sentId, text(userReceipt?.message_id), sentEventId].filter((v): v is string =>
    Boolean(v),
  );
  const projector = new BotEventProjector(options.perConversation, options.expectRunning, {
    mode: options.mode,
    pinnedTurnUserIds: pinnedIds,
  });
  const ownDeadline =
    options.deadlineSignal === undefined && options.timeoutSeconds !== undefined
      ? new AbortController()
      : undefined;
  const timer =
    ownDeadline && options.timeoutSeconds !== undefined
      ? setTimeout(() => ownDeadline.abort(), Math.min(2_147_483_647, options.timeoutSeconds * 1000))
      : undefined;
  const activeDeadline = options.deadlineSignal ?? ownDeadline?.signal;
  const signal =
    options.signal && activeDeadline
      ? AbortSignal.any([options.signal, activeDeadline])
      : (options.signal ?? activeDeadline ?? new AbortController().signal);
  let cursor = options.turnAnchor?.preSendLastEventId;
  const seen = new Set<string>();
  let anchored = !sentId && !sentEventId;
  const apply = (event: GatewayEvent, streamId?: string) => {
    const id = streamId || event.id;
    if (id && event.type !== 'event_delta') {
      if (seen.has(id)) return;
      seen.add(id);
      if (!options.perConversation || id.startsWith('ge_')) cursor = id;
    }
    if (!anchored) {
      const candidateSeq = parseEventSequence(id);
      if (
        sentEventSeq &&
        candidateSeq &&
        candidateSeq.prefix === sentEventSeq.prefix &&
        candidateSeq.seq < sentEventSeq.seq
      ) {
        return;
      }
      anchored =
        (Boolean(sentId) && event.message_id === sentId) || (Boolean(sentEventId) && id === sentEventId);
      if (!anchored) return;
    }
    projector.apply(event, streamId);
  };
  let checkingGroup = false;
  const confirmIdle = async (history: HistoryPage) => {
    if (history.confirmOlder && projector.currentState().state === 'COMPLETED') {
      checkingGroup = true;
      await history.confirmOlder();
      const verified = await options.loadHistory(cursor, signal);
      for (const event of verified.events) apply(event);
      if (verified.sessions) projector.setGroupSessions(verified.sessions);
      checkingGroup = false;
    }
  };
  const needsWait = () => ['RUNNING', 'UNKNOWN'].includes(projector.currentState().state);
  try {
    // 先消费服务端历史再补回执：避免在上一轮运行中插话时，回执先打开 anchored 把插话前的旧回复误归入新轮。
    const initial = await options.loadHistory(cursor, signal);
    for (const event of initial.events) apply(event);
    const historyIds = new Set(initial.events.map((event) => event.id).filter(Boolean));
    const historyMessageIds = new Set(initial.events.map((event) => text(event.message_id)).filter(Boolean));
    for (const sent of options.turnAnchor?.sentEvents ?? []) {
      const sid = sent.id;
      const smid = text(sent.message_id);
      if ((!sid || !historyIds.has(sid)) && (!smid || !historyMessageIds.has(smid))) {
        apply(sent);
      }
    }
    if (initial.sessions) projector.setGroupSessions(initial.sessions);
    if (anchored)
      projector.setRuntimeStatus(
        initial.status,
        initial.lastReplyEventId,
        initial.stopReason,
        initial.subagentStatus,
      );

    await confirmIdle(initial);
    if (needsWait()) options.onProgress?.(projector.snapshot());
    while (!signal.aborted && needsWait()) {
      const stream = new AbortController();
      const streamSignal = AbortSignal.any([signal, stream.signal]);
      // 状态流和消息流独立，周期性对账既可刷新长任务流，也能恢复静默断流。
      const refreshTimer = setTimeout(() => stream.abort(), 15000);
      try {
        const query = `?after=${encodeURIComponent(cursor ?? (options.perConversation ? 'ge_0' : 'be_0'))}`;
        const response = await options.gateway.openSseStream(options.streamPath + query, {
          trialTargetId: options.trialTargetId,
          signal: streamSignal,
        });
        if (response.body) {
          let questionGraceTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            for await (const { event, id } of readSseEvents(response.body, streamSignal)) {
              apply(event, id);
              if (
                event.type === 'bot.message' ||
                event.type === 'agent.message' ||
                event.type === 'bot.subagent_status' ||
                event.type === 'bot.session_status'
              ) {
                options.onProgress?.(projector.snapshot());
              }
              if (event.type !== 'event_delta' && !needsWait()) {
                const cur = projector.currentState();
                if (
                  cur.state === 'WAITING_INPUT' &&
                  !projector.hasQualifiedReply() &&
                  cur.runtimeStatus === 'running'
                ) {
                  questionGraceTimer ??= setTimeout(() => stream.abort(), 1200);
                  continue;
                }
                if (options.perConversation && cur.state === 'COMPLETED') {
                  checkingGroup = true;
                }
                // 退出 SSE 流后统一走 REST loadHistory 权威对账，防止 bot.session_status=idle 先于
                // bot.subagent_status=running 或最后一条持久化回复帧到达时提前误判 COMPLETED。
                break;
              }
            }
          } finally {
            if (questionGraceTimer !== undefined) clearTimeout(questionGraceTimer);
          }
        }
      } catch (error) {
        if (error instanceof CliError && ['AUTH_REQUIRED', 'BUSINESS_ERROR'].includes(error.code))
          throw error;
      } finally {
        clearTimeout(refreshTimer);
        stream.abort();
      }
      signal.throwIfAborted();
      const next = await options.loadHistory(cursor, signal);
      for (const event of next.events) apply(event);
      if (next.sessions) projector.setGroupSessions(next.sessions);
      checkingGroup = false;
      if (anchored)
        projector.setRuntimeStatus(next.status, next.lastReplyEventId, next.stopReason, next.subagentStatus);
      await confirmIdle(next);
      if (needsWait()) {
        options.onProgress?.(projector.snapshot());
      } else {
        return projector.snapshot();
      }
      await delay(500, undefined, { signal });
    }
    return projector.snapshot();
  } catch (error) {
    if (options.signal?.aborted) throw interrupted();
    if (activeDeadline?.aborted) {
      const snapshot = projector.snapshot();
      return checkingGroup ? { ...snapshot, state: 'UNKNOWN', runtimeStatus: 'unknown' } : snapshot;
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
