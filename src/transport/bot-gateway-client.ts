/** 直连 ux-gateway 的轻量运行时客户端（REST / SSE / OSS 分片直传），不依赖内网私有包。 */
import { constants as fsConstants, openAsBlob } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { link, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BotManagementApi, type BotTemporaryCredential } from '../api/bot-management-api.js';
import { getSuperunHostingDomain } from '../config/runtime-config.js';
import { CliError } from '../output/exit-codes.js';
import { object, text } from '../contracts/value.js';

export type BotConversationMode = 'setup' | 'trial';

export type GatewayEvent = Record<string, unknown> & {
  id?: string;
  type: string;
};

export type GatewayEventPage = {
  data: GatewayEvent[];
  next_page: string | null;
};

export type BotConversationRecord = {
  id: string;
  status?: string;
  bot_id?: string;
  group_id?: string;
  is_default?: boolean;
  workbench?: boolean;
  archived_at?: string | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
};

export type BotAttachmentInput = {
  file_id: string;
};

export type BotMessagePayload = {
  text: string;
  attachments?: BotAttachmentInput[];
  question_id?: string;
  question_answers?: string[][];
  question_skipped?: boolean;
  reply_to_message_id?: string;
  to_bot_id?: string;
};

export type SignedOssRequest = {
  url: string;
  headers?: Record<string, string>;
};

export type OssUploadAuthorization = {
  upload_token: string;
  part_size: number;
  parts: Array<SignedOssRequest & { part_number: number }>;
  complete: SignedOssRequest;
  abort: SignedOssRequest;
};

class DirectUploadUnavailable extends Error {
  constructor(readonly original: CliError) {
    super(original.message);
  }
}

const OSS_BATCH_SIZE = 32;
const OSS_REFRESH_AFTER_MS = 14 * 60 * 1000;
const OSS_HOST_PATTERN = /^[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/;
const OSS_ETAG_PATTERN = /^(?:"[0-9a-f]{32}"|[0-9a-f]{32})$/i;

function assertSignedOssUrl(rawUrl: string): void {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CliError('PROTOCOL_ERROR', '无效的 OSS 签名地址');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !OSS_HOST_PATTERN.test(url.hostname)
  ) {
    throw new CliError('PROTOCOL_ERROR', `拒绝向非允许的 OSS 地址发起传输：${url.origin}`);
  }
}

const MAX_EVENT_PAGES = 50;

async function collectEventPages(
  fetchPage: (page?: string) => Promise<GatewayEventPage>,
): Promise<GatewayEvent[]> {
  const events: GatewayEvent[] = [];
  const visited = new Set<string>();
  let page: string | undefined;
  for (let i = 0; i < MAX_EVENT_PAGES; i++) {
    const res = await fetchPage(page);
    events.push(...res.data);
    page = res.next_page || undefined;
    if (!page) return events;
    if (visited.has(page)) throw new CliError('PROTOCOL_ERROR', '事件分页游标重复');
    visited.add(page);
  }
  throw new CliError('PROTOCOL_ERROR', `增量事件超过 ${MAX_EVENT_PAGES} 页，请稍后用 state 重新读取`);
}

async function readExactChunk(
  fh: FileHandle,
  offset: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

const INTERNATIONAL_PRE_HOSTS = new Set([
  'superun-pre.prod.oversea.qima-inc.com',
  'uxarts-glow.pre.oversea.qima-inc.com',
  'uxarts-glow.pre.s.oversea.qima-inc.com',
]);

const OFFICE_GATEWAY = 'https://ux-gateway.pre.qima-inc.com';
const CHINA_GATEWAY = 'https://gateway.superun.com';
const INTERNATIONAL_GATEWAY = 'https://gateway.superun.ai';

/** 覆盖地址与 runtimeConfig 口径一致：只接受 HTTPS，仅回环地址放行 HTTP，避免凭证明文传输。 */
function validateGatewayOverride(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError('INVALID_ARGUMENT', 'SUPERUN_BOT_GATEWAY_URL 必须为有效的 HTTP(S) 地址');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new CliError(
      'INVALID_ARGUMENT',
      'SUPERUN_BOT_GATEWAY_URL 只接受 HTTPS 源站地址；本机开发可使用 HTTP',
    );
  }
  return url.origin;
}

/** 按 Glow 现网规则从 --endpoint 映射对应的 ux-gateway 基地址与集群头。 */
export function resolveBotGatewayOrigin(endpoint: string): {
  origin: string;
  originCluster: 'superun.com' | 'superun.ai';
} {
  const override = process.env.SUPERUN_BOT_GATEWAY_URL?.trim();
  const hostname = new URL(endpoint).hostname.toLowerCase();
  const isChina =
    !INTERNATIONAL_PRE_HOSTS.has(hostname) && getSuperunHostingDomain(endpoint) === 'superun.yun';
  const originCluster: 'superun.com' | 'superun.ai' = isChina ? 'superun.com' : 'superun.ai';
  if (override) {
    return { origin: validateGatewayOverride(override), originCluster };
  }
  if (INTERNATIONAL_PRE_HOSTS.has(hostname)) return { origin: INTERNATIONAL_GATEWAY, originCluster };
  if (hostname.endsWith('.qima-inc.com')) return { origin: OFFICE_GATEWAY, originCluster };
  return { origin: isChina ? CHINA_GATEWAY : INTERNATIONAL_GATEWAY, originCluster };
}

function guessMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.zip': 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}

/** @author xiuyu.yi */
export class BotGatewayClient {
  private readonly gatewayOrigin: string;
  private readonly originCluster: 'superun.com' | 'superun.ai';
  private readonly credentialCache: Map<string, BotTemporaryCredential>;
  private readonly capabilityState: {
    value?: {
      defaultConversation: boolean;
      structuredQuestionAnswers: boolean;
      groupRuntime?: boolean;
    };
  };
  /** CLI 上下文中断信号（Ctrl-C），合并到所有网关与 OSS 请求。 */
  private readonly cancelSignal?: AbortSignal;

  constructor(
    private readonly management: BotManagementApi,
    private readonly fetcher: typeof fetch = fetch,
    sharedState?: {
      credentialCache: Map<string, BotTemporaryCredential>;
      capabilityState: {
        value?: {
          defaultConversation: boolean;
          structuredQuestionAnswers: boolean;
          groupRuntime?: boolean;
        };
      };
    },
  ) {
    const resolved = resolveBotGatewayOrigin(management.client.config.endpoint);
    this.gatewayOrigin = resolved.origin;
    this.originCluster = resolved.originCluster;
    this.cancelSignal = management.client.signal;
    this.credentialCache = sharedState?.credentialCache ?? new Map<string, BotTemporaryCredential>();
    this.capabilityState = sharedState?.capabilityState ?? {};
  }

  /** 生成绑定步骤级取消信号的派生客户端（共享凭证与能力探测缓存）。 */
  withSignal(signal: AbortSignal): BotGatewayClient {
    const merged = this.mergeSignals(signal)!;
    return new BotGatewayClient(this.management.withSignal(merged), this.fetcher, {
      credentialCache: this.credentialCache,
      capabilityState: this.capabilityState,
    });
  }

  /** 写操作开始前检查取消状态，避免取消后继续注册文件或发送消息。 */
  assertNotCancelled(extraSignal?: AbortSignal): void {
    if (this.cancelSignal?.aborted || extraSignal?.aborted) {
      throw new CliError('INTERRUPTED', '已取消本地操作');
    }
  }

  private mergeSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
    const list = [...signals, this.cancelSignal].filter((s): s is AbortSignal => Boolean(s));
    if (list.length === 0) return undefined;
    return list.length === 1 ? list[0] : AbortSignal.any(list);
  }

  private async getKey(trialTargetId?: string, forceRefresh = false, signal?: AbortSignal): Promise<string> {
    const cacheKey = trialTargetId ?? 'setup';
    if (!forceRefresh) {
      const cached = this.credentialCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + 30_000) return cached.key;
    }
    const management = signal ? this.management.withSignal(signal) : this.management;
    const issued = await management.exchangeWorkbenchKey(trialTargetId);
    this.credentialCache.set(cacheKey, issued);
    return issued.key;
  }

  private async requestJson<T>(
    namespace: '/bot-runtime' | '/knowledge-libraries',
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
      body?: unknown;
      trialTargetId?: string;
      write?: boolean;
      allowEmptyResponse?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const url = `${this.gatewayOrigin}${namespace}${path}`;
    const maxAttempts = options.write ? 2 : 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      this.assertNotCancelled(options.signal);
      let key: string;
      try {
        key = await this.getKey(options.trialTargetId, attempt > 0 && options.write === true, options.signal);
      } catch (error) {
        if (
          !options.write &&
          attempt + 1 < maxAttempts &&
          error instanceof CliError &&
          (error.code === 'PROTOCOL_ERROR' || error.code === 'OUTCOME_UNKNOWN') &&
          !options.signal?.aborted &&
          !this.cancelSignal?.aborted
        ) {
          await delay(800 * (attempt + 1), undefined, {
            signal: this.mergeSignals(options.signal),
          }).catch(() => {});
          continue;
        }
        throw error;
      }
      this.assertNotCancelled(options.signal);
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), options.timeoutMs ?? 60_000);
      const signal = this.mergeSignals(timeout.signal, options.signal)!;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'X-Origin-Cluster': this.originCluster,
        };
        let body: string | FormData | undefined;
        if (options.body instanceof FormData) {
          body = options.body;
        } else if (options.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(options.body);
        }
        const response = await this.fetcher(url, {
          method: options.method ?? 'GET',
          headers,
          body,
          signal,
          redirect: 'error',
        });
        if (response.status === 401 && attempt === 0) {
          this.credentialCache.delete(options.trialTargetId ?? 'setup');
          continue;
        }
        if (
          !options.write &&
          attempt + 1 < maxAttempts &&
          (response.status === 502 || response.status === 503 || response.status === 504)
        ) {
          await delay(800 * (attempt + 1), undefined, {
            signal: this.mergeSignals(options.signal),
          }).catch(() => {});
          continue;
        }
        if (response.status === 204 && options.allowEmptyResponse) return undefined as T;
        const rawText = await response.text();
        let parsed: unknown;
        let parseFailed = false;
        if (rawText.trim()) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parseFailed = true;
          }
        }
        if (!response.ok) {
          const errObj = object(parsed);
          const execution = object(errObj.detail);
          if (
            options.write &&
            (execution.code === 'execution_rejected' || execution.code === 'execution_unknown')
          ) {
            throw new CliError(
              execution.code === 'execution_rejected' ? 'BUSINESS_ERROR' : 'OUTCOME_UNKNOWN',
              text(execution.message) ?? '消息已保存，请查询会话核对执行结果',
              {
                executionCode: execution.code,
                messageId: execution.message_id,
                conversationId: execution.conversation_id,
                httpStatus: response.status,
              },
            );
          }
          if (options.write && response.status === 409 && /\/messages(?:\?|$)/.test(path)) {
            throw new CliError(
              'BUSINESS_ERROR',
              text(errObj.detail) ??
                text(execution.message) ??
                text(errObj.message) ??
                '当前会话正在接收上一条消息（HTTP 409），请稍后重试发送',
              {
                httpStatus: 409,
                gatewayPath: `${namespace}${path}`,
                sendConflict: true,
                retryable: true,
              },
            );
          }
          const detail =
            text(errObj.detail) ??
            text(object(errObj.detail).message) ??
            text(errObj.message) ??
            text(errObj.msg) ??
            `Gateway 返回 HTTP ${response.status}`;
          const isJsonError =
            !parseFailed && Boolean(rawText.trim()) && typeof parsed === 'object' && parsed !== null;
          const errorCode =
            text(errObj.code) ?? text(object(errObj.detail).code) ?? text(object(errObj.error).code);
          const isGenericRouteMissing404 =
            response.status === 404 &&
            (!isJsonError ||
              errObj.detail === 'Not Found' ||
              (errorCode !== undefined &&
                /^(?:ROUTE_NOT_FOUND|PATH_NOT_FOUND|ENDPOINT_NOT_FOUND|UPSTREAM_NOT_FOUND|SERVICE_NOT_FOUND)$/i.test(
                  errorCode,
                )) ||
              /(?:^not found$|\bno (?:matching )?(?:upstream )?route\b|\broute[ _-]?not[ _-]?found\b|\bunknown (?:route|endpoint|path)\b|\bcannot (?:get|post|put|patch|delete)\b|\bno matching upstream\b)/i.test(
                detail.trim(),
              ));
          const validationErrors =
            response.status === 422 && Array.isArray(errObj.detail) ? errObj.detail : undefined;
          throw new CliError(
            response.status === 401 || response.status === 403
              ? 'AUTH_REQUIRED'
              : options.write && response.status >= 500
                ? 'OUTCOME_UNKNOWN'
                : 'BUSINESS_ERROR',
            detail,
            {
              httpStatus: response.status,
              gatewayPath: `${namespace}${path}`,
              isJsonError,
              ...(errorCode ? { errorCode } : {}),
              ...(isGenericRouteMissing404 ? { routeNotFound: true } : {}),
              ...(validationErrors ? { validationErrors } : {}),
            },
          );
        }
        if (!rawText.trim()) {
          if (options.allowEmptyResponse) return undefined as T;
          throw new CliError(
            options.write ? 'OUTCOME_UNKNOWN' : 'PROTOCOL_ERROR',
            options.write
              ? 'Gateway 返回空响应，写入结果不确定，请先查询服务端状态'
              : 'Gateway 返回意外的空响应',
            { httpStatus: response.status, gatewayPath: `${namespace}${path}` },
          );
        }
        if (parseFailed) {
          throw new CliError(
            options.write ? 'OUTCOME_UNKNOWN' : 'PROTOCOL_ERROR',
            options.write
              ? 'Gateway 返回非法 JSON，写入结果不确定，请先查询服务端状态'
              : 'Gateway 返回无法解析的 JSON 响应',
            { httpStatus: response.status, gatewayPath: `${namespace}${path}` },
          );
        }
        const parsedObj = object(parsed);
        if (typeof parsedObj.code === 'number' && parsedObj.code !== 0) {
          if ((parsedObj.code === 401 || parsedObj.code === 40101) && attempt === 0) {
            this.credentialCache.delete(options.trialTargetId ?? 'setup');
            continue;
          }
          const detail =
            text(parsedObj.detail) ??
            text(object(parsedObj.detail).message) ??
            text(parsedObj.message) ??
            text(parsedObj.msg) ??
            text(object(parsedObj.error).message) ??
            `Gateway 返回业务错误（code=${parsedObj.code}）`;
          throw new CliError(
            parsedObj.code === 401 || parsedObj.code === 403 ? 'AUTH_REQUIRED' : 'BUSINESS_ERROR',
            detail,
            {
              httpStatus: response.status,
              businessCode: parsedObj.code,
              gatewayPath: `${namespace}${path}`,
            },
          );
        }
        return parsed as T;
      } catch (error) {
        if (error instanceof CliError) throw error;
        if (options.signal?.aborted || this.cancelSignal?.aborted) {
          throw new CliError(
            options.write ? 'OUTCOME_UNKNOWN' : 'INTERRUPTED',
            options.write
              ? '写请求已发出后被取消，结果不确定，请先查询服务端状态'
              : '已停止本地等待，远端智能体任务不受影响',
          );
        }
        if (!options.write && attempt + 1 < maxAttempts) {
          await delay(800 * (attempt + 1), undefined, {
            signal: this.mergeSignals(options.signal),
          }).catch(() => {});
          continue;
        }
        throw new CliError(
          options.write ? 'OUTCOME_UNKNOWN' : 'PROTOCOL_ERROR',
          options.write ? '请求结果不确定，请先查询服务端状态，勿重复发送' : '请求 ux-gateway 失败或超时',
        );
      } finally {
        clearTimeout(timer);
      }
    }
    throw new CliError('AUTH_REQUIRED', '智能体工作台凭证刷新失败');
  }

  /** 打开有限时长 SSE 流；调用方在命中终态/交互/超时时立即通过 signal abort 断连。 */
  async openSseStream(
    path: string,
    options: { trialTargetId?: string; signal: AbortSignal },
  ): Promise<Response> {
    const url = `${this.gatewayOrigin}/bot-runtime${path}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.assertNotCancelled();
      const key = await this.getKey(options.trialTargetId, attempt > 0, options.signal);
      const response = await this.fetcher(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'text/event-stream',
          'X-Origin-Cluster': this.originCluster,
        },
        signal: this.mergeSignals(options.signal),
        redirect: 'error',
      });
      if (response.status === 401 && attempt === 0) {
        this.credentialCache.delete(options.trialTargetId ?? 'setup');
        continue;
      }
      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => '');
        throw new CliError(
          response.status === 401 || response.status === 403 ? 'AUTH_REQUIRED' : 'PROTOCOL_ERROR',
          errText || `SSE 流打开失败（HTTP ${response.status}）`,
          { httpStatus: response.status },
        );
      }
      return response;
    }
    throw new CliError('AUTH_REQUIRED', 'SSE 凭证刷新失败');
  }

  // ---- 单智能体会话 ----

  prepareBot(botId: string, trialTargetId?: string) {
    return this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/prepare`,
      {
        method: 'POST',
        body: {},
        trialTargetId,
        write: true,
      },
    );
  }

  /** 逐页查找首个可复用会话及只读旧历史会话（对齐 Glow prepare-conversation.ts）。 */
  async findFirstConversation(
    botId: string,
    trialTargetId?: string,
    signal?: AbortSignal,
  ): Promise<{ conversation?: BotConversationRecord; legacyConversationId?: string }> {
    let page: string | undefined;
    let legacyConversationId: string | undefined;
    const visited = new Set<string>();
    do {
      const params = new URLSearchParams({ include_legacy: 'true' });
      if (page) params.set('page', page);
      const res = await this.requestJson<{
        data?: BotConversationRecord[];
        legacy_conversations?: Array<{ id?: string }>;
        next_page?: string | null;
      }>('/bot-runtime', `/bots/${encodeURIComponent(botId)}/conversations?${params.toString()}`, {
        trialTargetId,
        signal,
      });
      legacyConversationId ??= res?.legacy_conversations?.find((item) => typeof item?.id === 'string')?.id;
      const isSetup = !trialTargetId;
      const first = Array.isArray(res?.data)
        ? res.data.find(
            (c) =>
              c?.id &&
              c.status !== 'terminated' &&
              !c.archived_at &&
              (isSetup
                ? c.is_default !== true && c.workbench !== false
                : c.is_default !== false && c.workbench !== true),
          )
        : undefined;
      if (first) return { conversation: first, ...(legacyConversationId ? { legacyConversationId } : {}) };
      page = res?.next_page || undefined;
      if (page && visited.has(page)) {
        throw new CliError('PROTOCOL_ERROR', '会话列表分页游标重复');
      }
      if (page) visited.add(page);
    } while (page);
    return { ...(legacyConversationId ? { legacyConversationId } : {}) };
  }

  /**
   * 创建 Bot / 小队前零副作用正向探测当前站点网关能力：
   * 仅当探测请求确已通过 FastAPI 路由匹配与 Pydantic 请求体验证（进入业务层对哨兵 ID 返回 JSON 业务 404，或对 limit=0 返回 422 参数校验）时才认定支持；
   * 任何 401/403 鉴权失败、5xx、网络错误、通用路由 404 或 extra_forbidden 均拒绝放行创建。
   */
  async assertFactoryRuntimeSupported(kind: 'bot' | 'group', signal?: AbortSignal): Promise<void> {
    const matchesSentinelDomain404 = (
      domain: 'bot' | 'bot_or_conversation' | 'group',
      code: string | undefined,
      msg: string,
    ): boolean => {
      const normalizedCode = (code ?? '').toUpperCase();
      const textMsg = msg.trim();
      const matchesBot =
        normalizedCode === 'BOT_NOT_FOUND' ||
        normalizedCode === 'AGENT_NOT_FOUND' ||
        textMsg.includes('bot_00000000000000000000000000000000') ||
        /(?:\bbot\b|智能体|机器人).*(?:not found|does not exist|not exist|不存在|未找到)|(?:not found|不存在|未找到).*(?:\bbot\b|智能体)/i.test(
          textMsg,
        );
      const matchesConversation =
        normalizedCode === 'CONVERSATION_NOT_FOUND' ||
        normalizedCode === 'SESSION_NOT_FOUND' ||
        textMsg.includes('conv_00000000000000000000000000000000') ||
        /(?:\bconversation\b|\bsession\b|会话).*(?:not found|does not exist|not exist|不存在|未找到)|(?:not found|不存在|未找到).*(?:\bconversation\b|\bsession\b|会话)/i.test(
          textMsg,
        );
      const matchesGroup =
        normalizedCode === 'GROUP_NOT_FOUND' ||
        normalizedCode === 'BOT_GROUP_NOT_FOUND' ||
        normalizedCode === 'TEAM_NOT_FOUND' ||
        textMsg.includes('grp_00000000000000000000000000000000') ||
        /(?:\bgroup\b|\bteam\b|小队|群组).*(?:not found|does not exist|not exist|不存在|未找到)|(?:not found|不存在|未找到).*(?:\bgroup\b|\bteam\b|小队|群组)/i.test(
          textMsg,
        );
      if (domain === 'bot') return matchesBot;
      if (domain === 'bot_or_conversation') return matchesBot || matchesConversation;
      return matchesGroup;
    };

    const matchesFieldValidation422 = (
      error: CliError,
      expectedLoc: { kind: 'body' | 'query'; field: string },
      expectedTypes: string[],
    ): boolean => {
      if (Array.isArray(error.details.validationErrors)) {
        return error.details.validationErrors.some((entry) => {
          const rec = object(entry);
          const loc = rec.loc;
          const errType = (text(rec.type) ?? '').toLowerCase();
          const locHit = Array.isArray(loc) && loc.includes(expectedLoc.field);
          return locHit && (expectedTypes.length === 0 || expectedTypes.some((t) => errType.includes(t)));
        });
      }
      const msg = error.message;
      const locPattern = new RegExp(
        `['"]loc['"]\\s*:\\s*[(\\[]\\s*['"]${expectedLoc.kind}['"]\\s*,\\s*['"]${expectedLoc.field}['"]\\s*[)\\]]`,
      );
      if (locPattern.test(msg)) {
        if (expectedTypes.length === 0) return true;
        const lower = msg.toLowerCase();
        return expectedTypes.some((t) => lower.includes(t));
      }
      return (
        msg.toLowerCase().includes(expectedLoc.field.toLowerCase()) &&
        /(?:greater|less|range|ge=|gt=|at least|valid boolean|bool_type|校验|参数)/i.test(msg)
      );
    };

    const evaluateProbe = (
      error: unknown,
      expectedDomain: 'bot' | 'bot_or_conversation' | 'group',
      forbiddenFields: string[],
      expectedValidation422?: { kind: 'body' | 'query'; field: string; types: string[] },
    ): 'SUPPORTED' | 'SCHEMA_UNSUPPORTED' | 'ROUTE_MISSING' => {
      if (!(error instanceof CliError)) throw error;
      if (error.code === 'INTERRUPTED') throw error;
      const status = Number(error.details.httpStatus);
      if (!Number.isFinite(status) || status >= 500 || status === 401 || status === 403) {
        throw error;
      }
      if (error.details.routeNotFound === true) {
        return 'ROUTE_MISSING';
      }
      if (status === 422) {
        const raw = JSON.stringify(error.details.validationErrors ?? error.message);
        if (raw.includes('extra_forbidden')) {
          return 'SCHEMA_UNSUPPORTED';
        }
        if (
          expectedValidation422 &&
          matchesFieldValidation422(error, expectedValidation422, expectedValidation422.types)
        ) {
          return 'SUPPORTED';
        }
        if (forbiddenFields.some((f) => raw.includes(f))) {
          return 'SCHEMA_UNSUPPORTED';
        }
      }
      if (
        status === 404 &&
        error.details.isJsonError === true &&
        matchesSentinelDomain404(expectedDomain, text(error.details.errorCode), error.message)
      ) {
        return 'SUPPORTED';
      }
      throw new CliError(
        'PROTOCOL_ERROR',
        `无法确认当前站点智能体工厂运行时网关能力（HTTP ${status}）：${error.message}`,
        { ...error.details, retryable: false },
      );
    };

    if (!this.capabilityState.value) {
      let defaultConversation = false;
      let structuredQuestionAnswers = false;
      const missingRoutes: string[] = [];

      // 使用零副作用的 Pydantic 字段类型探针（触发网关返回 422 JSON），避免国内边缘 HTTPGW 改写业务 404 为 HTML 误判路由缺失
      try {
        await this.requestJson('/bot-runtime', '/bots/bot_00000000000000000000000000000000/conversations', {
          method: 'POST',
          body: { isDefault: '__probe__' },
          signal,
          timeoutMs: 15_000,
        });
        defaultConversation = true;
      } catch (error) {
        const verdict = evaluateProbe(error, 'bot', ['isDefault'], {
          kind: 'body',
          field: 'isDefault',
          types: ['bool', 'boolean'],
        });
        if (verdict === 'SUPPORTED') defaultConversation = true;
        else if (verdict === 'ROUTE_MISSING') missingRoutes.push('/bot-runtime/bots/*/conversations');
      }

      try {
        await this.requestJson(
          '/bot-runtime',
          '/bots/bot_00000000000000000000000000000000/conversations/conv_00000000000000000000000000000000/messages',
          {
            method: 'POST',
            body: {
              text: 'probe',
              question_id: 'q_00000000000000000000000000000000',
              question_answers: [['opt_0']],
              question_skipped: '__probe__',
            },
            signal,
            timeoutMs: 15_000,
          },
        );
        structuredQuestionAnswers = true;
      } catch (error) {
        const verdict = evaluateProbe(
          error,
          'bot_or_conversation',
          ['question_answers', 'question_skipped'],
          {
            kind: 'body',
            field: 'question_skipped',
            types: ['bool', 'boolean'],
          },
        );
        if (verdict === 'SUPPORTED') structuredQuestionAnswers = true;
        else if (verdict === 'ROUTE_MISSING') missingRoutes.push('/bot-runtime/bots/*/messages');
      }

      if (missingRoutes.length > 0) {
        throw new CliError(
          'BUSINESS_ERROR',
          `当前站点网关缺少智能体工厂基础对话路由（${missingRoutes.join('、')}），已中止创建`,
          { gatewayOrigin: this.gatewayOrigin, missingRoutes, retryable: false },
        );
      }

      this.capabilityState.value = { defaultConversation, structuredQuestionAnswers };
    }

    if (kind === 'group' && this.capabilityState.value.groupRuntime === undefined) {
      let groupEventsSupported = false;
      let groupMessagesSupported = false;
      try {
        await this.requestJson(
          '/bot-runtime',
          '/group/grp_00000000000000000000000000000000/group-events?limit=0',
          { signal, timeoutMs: 15_000 },
        );
        groupEventsSupported = true;
      } catch (error) {
        const verdict = evaluateProbe(error, 'group', [], {
          kind: 'query',
          field: 'limit',
          types: ['greater', 'ge'],
        });
        groupEventsSupported = verdict === 'SUPPORTED';
      }

      if (groupEventsSupported) {
        try {
          await this.requestJson('/bot-runtime', '/group/grp_00000000000000000000000000000000/messages', {
            method: 'POST',
            body: {
              text: 'probe',
              question_id: 'q_00000000000000000000000000000000',
              question_answers: [['opt_0']],
              question_skipped: '__probe__',
            },
            signal,
            timeoutMs: 15_000,
          });
          groupMessagesSupported = true;
        } catch (error) {
          const verdict = evaluateProbe(error, 'group', ['question_answers', 'question_skipped'], {
            kind: 'body',
            field: 'question_skipped',
            types: ['bool', 'boolean'],
          });
          groupMessagesSupported = verdict === 'SUPPORTED';
        }
      }

      this.capabilityState.value.groupRuntime = groupEventsSupported && groupMessagesSupported;
    }

    const missing: string[] = [];
    if (!this.capabilityState.value.defaultConversation) {
      missing.push('默认试聊隔离会话（isDefault）');
    }
    if (!this.capabilityState.value.structuredQuestionAnswers) {
      missing.push('结构化题卡作答与跳题（question_answers / question_skipped）');
    }
    if (kind === 'group' && this.capabilityState.value.groupRuntime !== true) {
      missing.push('指挥官小队对话与消息路由（/bot-runtime/group/*/group-events & /messages）');
    }
    if (missing.length > 0) {
      throw new CliError(
        'BUSINESS_ERROR',
        `当前站点 bot-runtime 网关尚未完整部署智能体工厂运行时协议（缺少：${missing.join('、')}），已在创建前拦截以避免产生无法正常完成搭建与对话的对象`,
        {
          gatewayOrigin: this.gatewayOrigin,
          missingCapabilities: missing,
          retryable: false,
        },
      );
    }
  }

  async createConversation(botId: string, trialTargetId?: string, options?: { isDefault?: boolean }) {
    try {
      return await this.requestJson<BotConversationRecord>(
        '/bot-runtime',
        `/bots/${encodeURIComponent(botId)}/conversations`,
        {
          method: 'POST',
          // setup 模式不传额外字段，兼容未声明 isDefault 的旧网关；仅 trial 隔离会话显式传 isDefault: true。
          body: options?.isDefault ? { isDefault: true } : {},
          trialTargetId,
          write: true,
        },
      );
    } catch (error) {
      if (options?.isDefault && error instanceof CliError && Number(error.details.httpStatus) === 422) {
        throw new CliError(
          'BUSINESS_ERROR',
          '当前站点网关版本尚未部署隔离试聊会话协议（isDefault），暂无法开启隔离试聊',
          error.details,
        );
      }
      throw error;
    }
  }

  getConversation(botId: string, conversationId: string, trialTargetId?: string, signal?: AbortSignal) {
    return this.requestJson<BotConversationRecord>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}`,
      { trialTargetId, signal },
    );
  }

  async listBotEvents(
    botId: string,
    conversationId: string,
    options: {
      trialTargetId?: string;
      limit?: number;
      order?: 'asc' | 'desc';
      page?: string;
      after?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<GatewayEventPage> {
    const params = new URLSearchParams();
    if (options.limit) params.set('limit', String(options.limit));
    if (options.order) params.set('order', options.order);
    if (options.page) params.set('page', options.page);
    if (options.after) params.set('after', options.after);
    const qs = params.toString();
    const res = await this.requestJson<{
      data?: GatewayEvent[];
      next_page?: string | null;
      next?: string | null;
    }>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/bot-events${qs ? `?${qs}` : ''}`,
      { trialTargetId: options.trialTargetId, signal: options.signal },
    );
    return {
      data: Array.isArray(res?.data) ? res.data : [],
      next_page: res?.next_page ?? res?.next ?? null,
    };
  }

  /** 从 after 游标起读完全部增量分页（升序），避免断流期间积压事件只读到第一页。 */
  async listBotEventsAfter(
    botId: string,
    conversationId: string,
    after: string,
    trialTargetId?: string,
    signal?: AbortSignal,
  ): Promise<GatewayEvent[]> {
    return collectEventPages((page) =>
      this.listBotEvents(botId, conversationId, {
        trialTargetId,
        limit: 100,
        order: 'asc',
        ...(page ? { page } : { after }),
        signal,
      }),
    );
  }

  async sendMessage(
    botId: string,
    conversationId: string,
    payload: BotMessagePayload,
    trialTargetId?: string,
    options: { groupId?: string; signal?: AbortSignal } = {},
  ) {
    this.assertNotCancelled(options.signal);
    const query = options.groupId ? `?group_id=${encodeURIComponent(options.groupId)}` : '';
    let receipt;
    try {
      receipt = await this.requestJson<{
        data?: GatewayEvent[];
        message_id?: string;
        conversation_id?: string;
        delivery_status?: string;
      }>(
        '/bot-runtime',
        `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/messages${query}`,
        { method: 'POST', body: payload, trialTargetId, write: true, signal: options.signal },
      );
    } catch (error) {
      if (
        (payload.question_answers !== undefined || payload.question_skipped !== undefined) &&
        error instanceof CliError &&
        Number(error.details.httpStatus) === 422
      ) {
        throw new CliError(
          'BUSINESS_ERROR',
          '当前站点 bot-runtime 网关尚未支持题卡结构化作答或跳题协议（question_answers / question_skipped）',
          { ...error.details, retryable: false },
        );
      }
      throw error;
    }
    const user = receipt?.data?.find((event) => event.type === 'user.message');
    if (
      (receipt?.delivery_status !== undefined && receipt.delivery_status !== 'accepted') ||
      (!text(receipt?.message_id)?.trim() && !user?.id && !user?.message_id)
    ) {
      throw new CliError('OUTCOME_UNKNOWN', '消息回执不完整，请查询会话核对发送结果');
    }
    return receipt;
  }

  stopConversation(botId: string, conversationId: string, trialTargetId?: string, groupId?: string) {
    return this.requestJson<unknown>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/stop${groupId ? `?group_id=${encodeURIComponent(groupId)}` : ''}`,
      { method: 'POST', body: {}, trialTargetId, write: true, allowEmptyResponse: true },
    );
  }

  /** 归档并重置默认试聊会话（对齐 Glow archiveDefault / archiveGroupDefault，遇 409 运行中自动退避重试）。 */
  async resetTrialConversation(
    kind: 'bot' | 'group',
    targetId: string,
    signal?: AbortSignal,
  ): Promise<{ reset: boolean; archivedId?: string }> {
    const path =
      kind === 'bot'
        ? `/bots/${encodeURIComponent(targetId)}/conversations/default_conversation`
        : `/group/${encodeURIComponent(targetId)}/conversations/default_conversation`;
    const backoffMs = [400, 800, 1500, 2500];
    for (let attempt = 0; ; attempt++) {
      this.assertNotCancelled();
      try {
        const res = await this.requestJson<Record<string, unknown>>('/bot-runtime', path, {
          method: 'DELETE',
          trialTargetId: targetId,
          write: true,
          allowEmptyResponse: true,
          signal,
        });
        const archivedId = typeof res?.id === 'string' ? res.id : undefined;
        return { reset: true, ...(archivedId ? { archivedId } : {}) };
      } catch (error) {
        if (error instanceof CliError) {
          const status = Number(error.details.httpStatus);
          if (status === 204) return { reset: true };
          if (status === 404) {
            const errCode = (text(error.details.errorCode) ?? '').toUpperCase();
            const trimmedMsg = error.message.trim();
            if (
              error.details.routeNotFound === true ||
              error.details.isJsonError !== true ||
              /\bno (?:matching )?(?:upstream )?route\b|\broute[ _-]?not[ _-]?found\b|\bunknown (?:route|endpoint|path)\b|\bcannot delete\b/i.test(
                trimmedMsg,
              )
            ) {
              throw new CliError('BUSINESS_ERROR', `当前站点网关未部署默认试聊重置路由（${path}）`, {
                ...error.details,
                retryable: false,
              });
            }
            const isMissingDefaultConversation =
              errCode === 'CONVERSATION_NOT_FOUND' ||
              errCode === 'DEFAULT_CONVERSATION_NOT_FOUND' ||
              errCode === 'SESSION_NOT_FOUND' ||
              /^(?:default[_ ]?)?(?:conversation|session) (?:not found|does not exist|not exist)\.?$/i.test(
                trimmedMsg,
              ) ||
              /(?:no (?:active )?default[_ ]?conversation|default[_ ]?conversation .*not found|(?:默认|试聊)?会话不存在|未找到(?:默认|试聊)?会话)/i.test(
                trimmedMsg,
              );
            if (!isMissingDefaultConversation) {
              throw error;
            }
            return { reset: true };
          }
          if (status === 409 && attempt < backoffMs.length) {
            await delay(backoffMs[attempt]!, undefined, { signal: this.mergeSignals(signal) });
            continue;
          }
        }
        throw error;
      }
    }
  }

  /** 读取连接器授权卡的浏览器 OAuth 地址。 */
  async getConnectorAuthorizationUrl(
    botId: string,
    conversationId: string,
    cardId: string,
    actionId: string,
    options: { groupId?: string; trialTargetId?: string; signal?: AbortSignal } = {},
  ): Promise<{ authorizationUrl: string }> {
    const params = new URLSearchParams({ action_id: actionId });
    if (options.groupId) params.set('group_id', options.groupId);
    const raw = await this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/connector-cards/${encodeURIComponent(cardId)}/action?${params.toString()}`,
      { trialTargetId: options.trialTargetId, signal: options.signal },
    );
    const authorizationUrl = text(raw?.authorizationUrl);
    if (!authorizationUrl) {
      throw new CliError('PROTOCOL_ERROR', '连接器授权接口未返回有效的 authorizationUrl');
    }
    return { authorizationUrl };
  }

  /** 确认或取消连接器卡片授权动作（确认后会触发内置 bot-connector Routine 唤醒智能体续跑）。 */
  finishConnectorAction(
    botId: string,
    conversationId: string,
    cardId: string,
    actionId: string,
    cancel = false,
    options: { groupId?: string; trialTargetId?: string; signal?: AbortSignal } = {},
  ) {
    const query = options.groupId ? `?group_id=${encodeURIComponent(options.groupId)}` : '';
    return this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/connector-cards/${encodeURIComponent(cardId)}/action${query}`,
      {
        method: 'POST',
        body: { actionId, cancel },
        trialTargetId: options.trialTargetId,
        write: true,
        signal: options.signal,
      },
    );
  }

  /** 拉取最近原始执行事件（用于提取脱敏的工具执行活动提示）。 */
  async listRawConversationEvents(
    botId: string,
    conversationId: string,
    options: { limit?: number; groupId?: string; trialTargetId?: string; signal?: AbortSignal } = {},
  ): Promise<GatewayEvent[]> {
    const params = new URLSearchParams({
      limit: String(options.limit ?? 15),
      order: 'desc',
    });
    if (options.groupId) params.set('group_id', options.groupId);
    const res = await this.requestJson<{ data?: GatewayEvent[] }>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/events?${params.toString()}`,
      { trialTargetId: options.trialTargetId, signal: options.signal },
    );
    return Array.isArray(res?.data) ? res.data : [];
  }

  /** 换取指定会话云电脑的临时实时画面链接（默认有效期 3600 秒）。 */
  async getDesktopAccess(
    botId: string,
    conversationId: string,
    options: { trialTargetId?: string; groupId?: string; signal?: AbortSignal } = {},
  ): Promise<{ desktopUrl: string; expiresInSeconds: number; expiresAt: string }> {
    const query = options.groupId ? `?group_id=${encodeURIComponent(options.groupId)}` : '';
    const raw = await this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/desktop/access${query}`,
      {
        method: 'POST',
        body: {},
        trialTargetId: options.trialTargetId,
        signal: options.signal,
      },
    );
    const desktopUrl = text(raw?.url);
    if (!desktopUrl) {
      throw new CliError('PROTOCOL_ERROR', '云电脑访问接口未返回有效画面链接');
    }
    const expiresInSeconds =
      typeof raw?.expiresInSeconds === 'number' && Number.isFinite(raw.expiresInSeconds)
        ? Math.max(0, Math.floor(raw.expiresInSeconds))
        : 3600;
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
    return { desktopUrl, expiresInSeconds, expiresAt };
  }

  // ---- 指挥官（小队）会话 ----

  /** 只查询当前名册与调用方已观察到的会话。别名失效时再用实际 ID 核对。 */
  async groupSessions(
    groupId: string,
    conversations: ReadonlyMap<string, string>,
    trialTargetId?: string,
    signal?: AbortSignal,
  ) {
    const management = signal ? this.management.withSignal(signal) : this.management;
    const group = await management.getGroup(groupId);
    if (!group.leaderBotId || !Array.isArray(group.memberBotIds))
      throw new CliError('PROTOCOL_ERROR', '小队缺少指挥官或成员名册');
    const roster = new Set([group.leaderBotId, ...group.memberBotIds]);
    const ids = new Set([...roster, ...conversations.keys()]);
    const alias = trialTargetId ? 'default_conversation' : 'setup_conversation';
    const sessions = await Promise.all(
      [...ids].map(async (botId) => {
        const observed = conversations.get(botId);
        const candidates = new Set([...(roster.has(botId) ? [alias] : []), ...(observed ? [observed] : [])]);
        for (const id of candidates) {
          try {
            const record = await this.requestJson<BotConversationRecord>(
              '/bot-runtime',
              `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(id)}?group_id=${encodeURIComponent(groupId)}`,
              { trialTargetId, signal },
            );
            return { ...record, bot_id: botId, leader: botId === group.leaderBotId };
          } catch (error) {
            if (!(error instanceof CliError) || error.details.httpStatus !== 404) throw error;
          }
        }
        return observed
          ? { id: observed, bot_id: botId, leader: botId === group.leaderBotId, status: 'unknown' }
          : undefined;
      }),
    );
    return sessions.flatMap((session) => (session ? [session as BotConversationRecord] : []));
  }

  async listGroupEvents(
    groupId: string,
    options: {
      trialTargetId?: string;
      limit?: number;
      order?: 'asc' | 'desc';
      page?: string;
      after?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<GatewayEventPage> {
    const params = new URLSearchParams();
    if (options.limit) params.set('limit', String(options.limit));
    if (options.order) params.set('order', options.order);
    if (options.page) params.set('page', options.page);
    if (options.after) params.set('after', options.after);
    const qs = params.toString();
    let res;
    try {
      res = await this.requestJson<{
        data?: GatewayEvent[];
        next_page?: string | null;
        next?: string | null;
      }>('/bot-runtime', `/group/${encodeURIComponent(groupId)}/group-events${qs ? `?${qs}` : ''}`, {
        trialTargetId: options.trialTargetId,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof CliError && error.details.routeNotFound === true) {
        throw new CliError(
          'BUSINESS_ERROR',
          '当前站点 bot-runtime 网关尚未部署指挥官小队事件路由（/bot-runtime/group/*/group-events）',
          { ...error.details, retryable: false },
        );
      }
      throw error;
    }
    return {
      data: Array.isArray(res?.data) ? res.data : [],
      next_page: res?.next_page ?? res?.next ?? null,
    };
  }

  /** 小队增量事件分页读完。 */
  async listGroupEventsAfter(
    groupId: string,
    after: string,
    trialTargetId?: string,
    signal?: AbortSignal,
  ): Promise<GatewayEvent[]> {
    return collectEventPages((page) =>
      this.listGroupEvents(groupId, {
        trialTargetId,
        limit: 100,
        order: 'asc',
        ...(page ? { page } : { after }),
        signal,
      }),
    );
  }

  async sendGroupMessage(
    groupId: string,
    payload: BotMessagePayload,
    trialTargetId?: string,
    signal?: AbortSignal,
  ) {
    this.assertNotCancelled(signal);
    let receipt;
    try {
      receipt = await this.requestJson<{
        message_id: string;
        conversation_id: string;
        delivery_status: string;
        data?: GatewayEvent[];
      }>('/bot-runtime', `/group/${encodeURIComponent(groupId)}/messages`, {
        method: 'POST',
        body: payload,
        trialTargetId,
        write: true,
        signal,
      });
    } catch (error) {
      if (error instanceof CliError && error.details.routeNotFound === true) {
        throw new CliError(
          'BUSINESS_ERROR',
          '当前站点 bot-runtime 网关尚未部署指挥官小队消息路由（/bot-runtime/group/*/messages）',
          { ...error.details, retryable: false },
        );
      }
      if (
        (payload.question_answers !== undefined || payload.question_skipped !== undefined) &&
        error instanceof CliError &&
        Number(error.details.httpStatus) === 422
      ) {
        throw new CliError(
          'BUSINESS_ERROR',
          '当前站点 bot-runtime 网关尚未支持题卡结构化作答或跳题协议（question_answers / question_skipped）',
          { ...error.details, retryable: false },
        );
      }
      throw error;
    }
    const user = receipt?.data?.find((event) => event.type === 'user.message');
    const directId = text((receipt as Record<string, unknown>)?.id);
    if (
      (receipt?.delivery_status !== undefined && receipt.delivery_status !== 'accepted') ||
      (!text(receipt?.message_id)?.trim() && !directId && !user?.id && !user?.message_id)
    ) {
      throw new CliError('OUTCOME_UNKNOWN', '小队消息回执不完整，请读取小队状态后确认发送结果');
    }
    return receipt;
  }

  // ---- 右侧只读能力：记忆 / 技能 / 文件 ----

  async listMemories(
    botId: string,
    storeId: string,
  ): Promise<Array<{ id: string; content: string; content_sha256?: string }>> {
    const entries: Array<{ id: string; content: string; content_sha256?: string }> = [];
    let page: string | undefined;
    const seen = new Set<string>();
    do {
      const qs = page ? `?page=${encodeURIComponent(page)}` : '';
      const res = await this.requestJson<{
        data?: Array<{ id: string; type?: string; content: string; content_sha256?: string }>;
        next_page?: string | null;
      }>(
        '/bot-runtime',
        `/bots/${encodeURIComponent(botId)}/memory-stores/${encodeURIComponent(storeId)}/memories${qs}`,
      );
      for (const item of res?.data ?? []) {
        if (item.type && item.type !== 'memory') continue;
        entries.push({ id: item.id, content: item.content, content_sha256: item.content_sha256 });
      }
      page = res?.next_page || undefined;
      if (page && seen.has(page)) throw new CliError('PROTOCOL_ERROR', '记忆列表分页游标重复');
      if (page) seen.add(page);
    } while (page);
    return entries;
  }

  deleteMemory(botId: string, storeId: string, memoryId: string, expectedSha256?: string) {
    const qs =
      expectedSha256 && /^[a-f0-9]{64}$/.test(expectedSha256)
        ? `?expected_content_sha256=${encodeURIComponent(expectedSha256)}`
        : '';
    return this.requestJson<unknown>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/memory-stores/${encodeURIComponent(storeId)}/memories/${encodeURIComponent(memoryId)}${qs}`,
      { method: 'DELETE', write: true, allowEmptyResponse: true },
    );
  }

  undoSharedMemory(botId: string, conversationId: string, cardId: string) {
    return this.requestJson<unknown>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/conversations/${encodeURIComponent(conversationId)}/shared-memory/${encodeURIComponent(cardId)}/undo`,
      { method: 'POST', body: {}, write: true, allowEmptyResponse: true },
    );
  }

  readSkill(botId: string, skillKey: string) {
    return this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillKey)}`,
    );
  }

  readSkillFile(botId: string, skillKey: string, filePath: string, offset = 0) {
    const params = new URLSearchParams({ path: filePath });
    if (offset > 0) params.set('offset', String(offset));
    return this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillKey)}/file?${params.toString()}`,
    );
  }

  async uploadSkillPackage(
    botId: string,
    input: {
      key: string;
      name: string;
      enabled?: boolean;
      zipFilePath: string;
      expectedVersion?: number;
    },
  ) {
    const info = await stat(input.zipFilePath);
    if (!info.isFile() || info.size <= 0) {
      throw new CliError('INVALID_ARGUMENT', `技能包必须是有效的非空 .zip 文件：${input.zipFilePath}`);
    }
    if (info.size > 30 * 1024 * 1024) {
      throw new CliError('INVALID_ARGUMENT', '自定义技能包大小不能超过 30MB');
    }
    const blob = await openAsBlob(input.zipFilePath, { type: 'application/zip' });
    const form = new FormData();
    form.append('key', input.key);
    form.append('name', input.name);
    form.append('enabled', (input.enabled ?? true) ? 'true' : 'false');
    if (input.expectedVersion !== undefined) {
      form.append('expectedVersion', String(input.expectedVersion));
    }
    form.append('package', blob, `${input.key}.zip`);
    return this.requestJson<Record<string, unknown>>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/skills`,
      { method: 'POST', body: form, write: true },
    );
  }

  async downloadSkillPackage(
    botId: string,
    skillKey: string,
    outputFilePath: string,
    overwrite = false,
  ): Promise<{ savedPath: string; sizeBytes: number }> {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(skillKey)) {
      throw new CliError('INVALID_ARGUMENT', '无效的 skillKey 格式');
    }
    const targetPath = resolve(outputFilePath);
    const parentDir = dirname(targetPath);
    await mkdir(parentDir, { recursive: true });
    const parentInfo = await lstat(parentDir);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new CliError('INVALID_ARGUMENT', `目标父目录无效或为符号链接：${parentDir}`);
    }
    const existingInfo = await lstat(targetPath).catch(() => undefined);
    if (existingInfo) {
      if (existingInfo.isSymbolicLink() || existingInfo.isDirectory()) {
        throw new CliError('INVALID_ARGUMENT', `拒绝覆盖目录或符号链接：${targetPath}`);
      }
      if (!overwrite) {
        throw new CliError(
          'INVALID_ARGUMENT',
          `目标文件已存在：${targetPath}（如需覆盖请显式传入 overwrite 参数）`,
        );
      }
    }

    const MAX_SKILL_ZIP_BYTES = 35 * 1024 * 1024;
    const url = `${this.gatewayOrigin}/bot-runtime/bots/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillKey)}/package`;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.assertNotCancelled();
      const key = await this.getKey(undefined, attempt > 0);
      const response = await this.fetcher(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/zip',
          'X-Origin-Cluster': this.originCluster,
        },
        signal: this.cancelSignal,
        redirect: 'error',
      });
      if (response.status === 401 && attempt === 0) {
        this.credentialCache.delete('setup');
        continue;
      }
      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => '');
        throw new CliError('BUSINESS_ERROR', errText || `下载技能包失败（HTTP ${response.status}）`, {
          httpStatus: response.status,
        });
      }

      const tempPath = `${targetPath}.${randomUUID()}.tmp`;
      const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
      const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow;
      let fh: FileHandle | undefined;
      let totalBytes = 0;
      try {
        fh = await open(tempPath, flags, 0o600);
        const reader = response.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_SKILL_ZIP_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new CliError('PROTOCOL_ERROR', '技能包响应体积超过 35MB 安全上限，已中止下载');
            }
            await fh.write(value);
          }
        }
        await fh.sync();
        await fh.close();
        fh = undefined;
        if (!overwrite) {
          // 使用 POSIX link(2) 原子无覆盖落盘，彻底消除并发下载 lstat -> rename 的覆盖竞态窗口
          try {
            await link(tempPath, targetPath);
          } catch (linkErr) {
            if ((linkErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
              throw new CliError(
                'INVALID_ARGUMENT',
                `目标文件已存在：${targetPath}（如需覆盖请显式传入 overwrite 参数）`,
              );
            }
            throw linkErr;
          }
          await unlink(tempPath).catch(() => undefined);
        } else {
          await rename(tempPath, targetPath);
        }
        return { savedPath: targetPath, sizeBytes: totalBytes };
      } catch (error) {
        await fh?.close().catch(() => undefined);
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
    throw new CliError('AUTH_REQUIRED', '工作台凭证刷新失败');
  }

  listBotFiles(
    botId: string,
    options: { limit?: number; cursor?: string; groupId?: string; trialTargetId?: string } = {},
  ) {
    const params = new URLSearchParams();
    if (options.limit) params.set('limit', String(options.limit));
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.groupId) params.set('group_id', options.groupId);
    const qs = params.toString();
    return this.requestJson<{ data?: unknown[]; next_cursor?: string | null }>(
      '/bot-runtime',
      `/bots/${encodeURIComponent(botId)}/files${qs ? `?${qs}` : ''}`,
      { trialTargetId: options.trialTargetId },
    );
  }

  botFileDownloadUrl(fileId: string, trialTargetId?: string) {
    return this.requestJson<{
      url: string;
      expires_at: string;
      filename?: string;
      mime_type?: string;
      size_bytes?: number;
    }>('/bot-runtime', `/files/${encodeURIComponent(fileId)}/download-url?disposition=attachment`, {
      trialTargetId,
    });
  }

  // ---- 右侧知识库（只读 + 本地文件直传 OSS + organize） ----

  async listKnowledgeLibraries(): Promise<Array<Record<string, unknown>>> {
    const res = await this.requestJson<{ data?: Array<Record<string, unknown>> }>('/knowledge-libraries', '');
    return Array.isArray(res?.data) ? res.data : [];
  }

  async createKnowledgeLibrary(name: string): Promise<{ id: string; name: string }> {
    const raw = await this.requestJson<Record<string, unknown>>('/knowledge-libraries', '', {
      method: 'POST',
      body: { name },
      write: true,
    });
    const id = text(raw?.id);
    if (!id || !id.startsWith('kl_')) {
      throw new CliError(
        'OUTCOME_UNKNOWN',
        '创建知识库请求已返回但未包含有效的 kl_ 标识，请先列出知识库确认',
      );
    }
    return { id, name: text(raw?.name) ?? name };
  }

  getKnowledgeLibrary(libraryId: string) {
    return this.requestJson<Record<string, unknown>>(
      '/knowledge-libraries',
      `/${encodeURIComponent(libraryId)}`,
    );
  }

  async listKnowledgeEntries(libraryId: string, path = '', commitId?: string): Promise<unknown[]> {
    const normalizedPath = path.trim().replace(/^\/+|\/+$/g, '');
    const params = new URLSearchParams();
    if (normalizedPath) params.set('path', normalizedPath);
    if (commitId) params.set('commit_id', commitId);
    const qs = params.toString();
    const res = await this.requestJson<{ data?: unknown[] }>(
      '/knowledge-libraries',
      `/${encodeURIComponent(libraryId)}/entries${qs ? `?${qs}` : ''}`,
    );
    return Array.isArray(res?.data) ? res.data : [];
  }

  organizeKnowledgeLibrary(libraryId: string) {
    return this.requestJson<Record<string, unknown>>(
      '/knowledge-libraries',
      `/${encodeURIComponent(libraryId)}/organize`,
      { method: 'POST', write: true },
    );
  }

  private async fetchSignedOss(
    method: 'PUT' | 'POST' | 'DELETE',
    signed: SignedOssRequest,
    body?: BodyInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    assertSignedOssUrl(signed.url);
    if (method !== 'DELETE') this.assertNotCancelled(signal);
    return this.fetcher(signed.url, {
      method,
      headers: signed.headers,
      body,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      // 取消时仍需尽力发出 abort 清理分片，因此 DELETE 不绑定取消信号。
      signal: method === 'DELETE' ? AbortSignal.timeout(3000) : this.mergeSignals(signal),
    });
  }

  /** 通过签名 OSS 分片上传本地文件并注册，返回文件 ID。 */
  async uploadFileToOss(
    localPath: string,
    scope: {
      botId?: string;
      groupId?: string;
      libraryId?: string;
      trialTargetId?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ id: string; filename: string; mimeType: string; sizeBytes: number }> {
    this.assertNotCancelled(scope.signal);
    const info = await stat(localPath);
    if (!info.isFile()) throw new CliError('INVALID_ARGUMENT', `不是有效文件：${localPath}`);
    if (info.size <= 0) throw new CliError('INVALID_ARGUMENT', `不能上传空文件：${localPath}`);
    const filename = basename(localPath);
    const mimeType = guessMimeType(localPath);
    const sizeBytes = info.size;

    let signedAt = Date.now();
    let currentAuth = await this.requestJson<OssUploadAuthorization>(
      '/bot-runtime',
      '/file-uploads/authorize',
      {
        method: 'POST',
        body: {
          filename,
          mime_type: mimeType,
          size_bytes: sizeBytes,
          ...(scope.botId ? { bot_id: scope.botId } : {}),
          ...(scope.groupId ? { group_id: scope.groupId } : {}),
          ...(scope.libraryId ? { library_id: scope.libraryId } : {}),
        },
        trialTargetId: scope.trialTargetId,
        write: true,
        signal: scope.signal,
      },
    ).catch((error) => {
      if (
        scope.libraryId &&
        error instanceof CliError &&
        [404, 501].includes(Number(error.details.httpStatus))
      ) {
        throw new DirectUploadUnavailable(error);
      }
      throw error;
    });

    const uploadToken = currentAuth.upload_token;
    const partSize = currentAuth.part_size;
    const partCount = Math.ceil(sizeBytes / partSize);
    const refreshAuth = async (partNumbers: number[]) => {
      signedAt = Date.now();
      currentAuth = await this.requestJson<OssUploadAuthorization>(
        '/bot-runtime',
        '/file-uploads/authorize',
        {
          method: 'POST',
          body: { upload_token: uploadToken, part_numbers: partNumbers },
          trialTargetId: scope.trialTargetId,
          write: true,
        },
      );
    };

    const manifest: string[] = [];
    let fh: FileHandle | undefined;
    try {
      if (!Number.isSafeInteger(partSize) || partSize <= 0 || partCount <= 0 || partCount > 10_000) {
        throw new CliError(
          'PROTOCOL_ERROR',
          `无效的 OSS 分片参数：part_size=${partSize}, size_bytes=${sizeBytes}`,
        );
      }

      fh = await open(localPath, 'r');
      for (let first = 1; first <= partCount; first += OSS_BATCH_SIZE) {
        const batchNumbers = Array.from(
          { length: Math.min(OSS_BATCH_SIZE, partCount - first + 1) },
          (_, idx) => first + idx,
        );
        const signedParts = new Map(currentAuth.parts.map((p) => [p.part_number, p]));
        const missing = batchNumbers.filter((n) => !signedParts.has(n));
        if (missing.length > 0) {
          await refreshAuth(missing);
          for (const p of currentAuth.parts) signedParts.set(p.part_number, p);
        }

        for (const partNumber of batchNumbers) {
          if (Date.now() - signedAt >= OSS_REFRESH_AFTER_MS) {
            await refreshAuth(batchNumbers.filter((n) => n >= partNumber));
            signedParts.clear();
            for (const part of currentAuth.parts) signedParts.set(part.part_number, part);
          }
          const signedPart = signedParts.get(partNumber);
          if (!signedPart) {
            throw new CliError('PROTOCOL_ERROR', `OSS 授权缺少第 ${partNumber} 片的签名地址`);
          }
          const start = (partNumber - 1) * partSize;
          const expectedLength = Math.min(partSize, sizeBytes - start);
          const chunk = await readExactChunk(fh, start, expectedLength);
          if (chunk.byteLength !== expectedLength) {
            throw new CliError(
              'PROTOCOL_ERROR',
              `读取本地文件分片 ${partNumber} 失败：文件在上传期间发生变化`,
            );
          }
          const resp = await this.fetchSignedOss('PUT', signedPart, chunk, scope.signal);
          if (!resp.ok) {
            throw new CliError('PROTOCOL_ERROR', `OSS 分片 ${partNumber} 上传失败（HTTP ${resp.status}）`);
          }
          const etag = resp.headers.get('ETag');
          if (!etag || !OSS_ETAG_PATTERN.test(etag)) {
            throw new CliError('PROTOCOL_ERROR', `OSS 分片 ${partNumber} 缺少或返回非法 ETag`);
          }
          manifest[partNumber - 1] =
            `<Part><PartNumber>${partNumber}</PartNumber><ETag>${etag}</ETag></Part>`;
        }
      }

      if (manifest.length !== partCount) {
        throw new CliError('PROTOCOL_ERROR', 'OSS 分片清单不完整，已中止合并');
      }
      if (Date.now() - signedAt >= OSS_REFRESH_AFTER_MS) {
        await refreshAuth([]);
      }
      const completeXml = `<CompleteMultipartUpload>${manifest.join('')}</CompleteMultipartUpload>`;
      const completeResp = await this.fetchSignedOss('POST', currentAuth.complete, completeXml, scope.signal);
      if (!completeResp.ok) {
        throw new CliError('PROTOCOL_ERROR', `OSS 合并分片失败（HTTP ${completeResp.status}）`);
      }
      if (!/<CompleteMultipartUploadResult(?:[\s>])/u.test(await completeResp.text())) {
        throw new CliError('PROTOCOL_ERROR', 'OSS 合并分片返回了非预期响应');
      }
    } catch (error) {
      await this.fetchSignedOss('DELETE', currentAuth.abort).catch(() => undefined);
      this.assertNotCancelled(scope.signal);
      throw error;
    } finally {
      await fh?.close().catch(() => undefined);
    }

    this.assertNotCancelled(scope.signal);
    for (let attempt = 1; ; attempt++) {
      try {
        const registered = await this.requestJson<{ id?: string }>('/bot-runtime', '/files/register', {
          method: 'POST',
          body: { upload_token: uploadToken },
          trialTargetId: scope.trialTargetId,
          write: true,
          signal: scope.signal,
        });
        if (!registered?.id) throw new CliError('PROTOCOL_ERROR', '文件注册成功但未返回 file_id');
        return { id: registered.id, filename, mimeType, sizeBytes };
      } catch (error) {
        if (!(error instanceof CliError) || attempt >= 3) throw error;
        const status = Number(error.details.httpStatus);
        if (!(status === 409 || status >= 500)) throw error;
        await delay(attempt * 300, undefined, { signal: this.mergeSignals(scope.signal) }).catch(() =>
          this.assertNotCancelled(scope.signal),
        );
      }
    }
  }

  async uploadKnowledgeFile(libraryId: string, localPath: string, targetPath?: string) {
    const filename = basename(localPath);
    const trimmedTarget = targetPath?.trim();
    const entryPath = trimmedTarget
      ? trimmedTarget.endsWith('/')
        ? `${trimmedTarget.replace(/^\/+|\/+$/g, '')}/${filename}`.replace(/^\/+/, '')
        : trimmedTarget.replace(/^\/+|\/+$/g, '') || filename
      : filename;
    let uploaded;
    try {
      uploaded = await this.uploadFileToOss(localPath, { libraryId });
    } catch (error) {
      if (!(error instanceof DirectUploadUnavailable)) throw error;
      const largeFile =
        /\.(?:zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|mp3|wav|m4a|aac|ogg|flac|opus|mp4|mov|webm|mkv|avi|m4v)$/i.test(
          filename,
        );
      const blob = await openAsBlob(localPath, { type: guessMimeType(localPath) });
      if (blob.size > (largeFile ? 100 : 20) * 1024 * 1024) throw error.original;
      const body = new FormData();
      body.set('path', entryPath);
      body.set('file', blob, filename);
      return this.requestJson<Record<string, unknown>>(
        '/knowledge-libraries',
        `/${encodeURIComponent(libraryId)}/attachments`,
        { method: 'PUT', body, write: true },
      );
    }
    return this.requestJson<Record<string, unknown>>(
      '/knowledge-libraries',
      `/${encodeURIComponent(libraryId)}/entries/bind`,
      {
        method: 'POST',
        body: { path: entryPath, fileId: uploaded.id },
        write: true,
      },
    );
  }
}
