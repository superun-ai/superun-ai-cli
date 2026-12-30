/** 项目、附件和风格结果查询。@author xiuyu.yi */
import type { ApiClient } from '../transport/api-client.js';
import { querySessionExtra } from './project-mode.js';
import { list, object, text } from '../contracts/value.js';
import type { JsonObject } from '../contracts/value.js';
import { z } from 'zod';
import { parseWire } from '../contracts/node-wire.js';
import { CliError } from '../output/exit-codes.js';
import { matchesRouteConfigFilename, ROUTE_CONFIG_FILENAMES } from '../conversation/route-parser.js';
import type { RouteConfigAttachmentCandidate } from '../conversation/route-parser.js';

const referenceSourcesSchema = z.array(
  z.object({
    messageId: z.string(),
    role: z.number(),
    roundExtra: z.record(z.unknown()).default({}),
    parsedContents: z.array(z.string()),
  }),
);
const messageContextSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  role: z.literal(1),
  preMessageId: z.string().nullish(),
  roundExtra: z.record(z.unknown()).default({}),
});
const userFreeQuotaSchema = z
  .object({
    items: z.array(
      z.object({
        quotaKey: z.string().min(1),
        scope: z.enum(['user', 'session']),
        limit: z.number().int().nonnegative(),
        used: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
      }),
    ),
  })
  .passthrough();
export type UserFreeQuotaItem = z.infer<typeof userFreeQuotaSchema>['items'][number];

const snapshotHistoryItemsSchema = z.array(
  z.object({
    encryptedId: z.string().min(1),
    messageId: z.string().min(1),
    createdAt: z.number().finite(),
    summary: z.string().nullish(),
    isCurrentVersion: z.boolean(),
    visitUrl: z.string().nullish(),
    type: z.number().int(),
    bookmarkStatus: z.number().int().nullish(),
    deployStatus: z.number().int().nullish(),
  }),
);
const snapshotHistoryPageSchema = z.union([
  z.object({
    data: snapshotHistoryItemsSchema,
    totalCount: z.number().int().nonnegative().safe(),
  }),
  // 部分网关只返回已拆包的列表；不能把本页数量冒充历史总数。
  snapshotHistoryItemsSchema,
]);

const PREFIX = '/api/uxa-center/agent/AgentQuery';
export class AgentQueryApi {
  constructor(private readonly client: ApiClient) {}
  /** 创作按当前附件读取；发布按 sessionKey 复用 Container 的线上文件/发布快照链路。 */
  async routeConfig(
    source: { sessionId: string } | { sessionKey: string },
  ): Promise<RouteConfigAttachmentCandidate | undefined> {
    let candidates: Array<RouteConfigAttachmentCandidate>;
    if ('sessionId' in source) {
      const raw = await this.client.call(`${PREFIX}/querySessionAttachmentsExcludeInternalAndCompiled`, {
        sessionId: source.sessionId,
        withContent: false,
        filenamesForAttachmentContent: [...ROUTE_CONFIG_FILENAMES],
      });
      if (!Array.isArray(raw)) throw new CliError('PROTOCOL_ERROR', '路由附件清单格式不正确');
      candidates = raw
        .map(object)
        .filter((item) => typeof item.name === 'string')
        .map((item) => ({
          name: String(item.name),
          content: typeof item.content === 'string' ? item.content : undefined,
        }));
    } else {
      candidates = ROUTE_CONFIG_FILENAMES.flatMap((name) => [{ name }, { name: name.slice(4) }]);
    }
    for (const filename of ROUTE_CONFIG_FILENAMES) {
      for (const candidate of candidates) {
        // 使用 Glow 的文件名匹配规则，也支持返回附件带工作目录前缀的项目。
        if (!matchesRouteConfigFilename(candidate.name, filename)) continue;
        let content = candidate.content;
        if (!content) {
          const raw = await this.client.call(`${PREFIX}/queryAttachment`, {
            ...source,
            name: candidate.name,
          });
          if (raw != null && typeof raw !== 'string')
            throw new CliError('PROTOCOL_ERROR', '路由文件内容格式不正确');
          content = typeof raw === 'string' ? raw : undefined;
        }
        if (content?.trim()) return { name: candidate.name, content };
      }
    }
    return undefined;
  }
  async messageContext(sessionId: string, messageId: string) {
    const message = parseWire(
      messageContextSchema,
      await this.client.call(`${PREFIX}/queryMessage`, {
        sessionId,
        messageId,
        option: { withContent: false, withRoundExtra: true },
      }),
    );
    if (message.sessionId !== sessionId || message.messageId !== messageId)
      throw new CliError('PROTOCOL_ERROR', '风格衔接的消息来源不一致，请重新查询当前状态');
    return message;
  }
  async messageReferenceSource(sessionId: string, messageId: string) {
    const rows = parseWire(
      referenceSourcesSchema,
      await this.client.call(`${PREFIX}/batchQueryMessageReferenceSources`, {
        sessionId,
        messageIds: [messageId],
      }),
    );
    if (rows.length !== 1 || rows[0]?.messageId !== messageId || rows[0].role !== 1)
      throw new CliError('PROTOCOL_ERROR', '后台回执的来源消息缺失或不一致，请重新查询当前状态');
    return rows[0];
  }
  async sessions(input: JsonObject): Promise<JsonObject> {
    return object(await this.client.call(`${PREFIX}/pageQuerySessionByLastId`, input));
  }
  async extra(sessionId: string, timeoutMs?: number): Promise<JsonObject> {
    return object(await querySessionExtra(this.client, sessionId, timeoutMs));
  }
  async snapshots(sessionId: string): Promise<unknown> {
    return this.client.call('/api/uxa-center/agent/SessionSnapshot/pageQuerySessionSnapshotHistory', {
      sessionId,
      page: 1,
      pageSize: 50,
    });
  }
  async developmentSnapshots(sessionId: string, page: number): Promise<unknown> {
    return this.client.call('/api/uxa-center/agent/SessionSnapshot/pageQuerySessionSnapshotHistoryV2', {
      sessionId,
      previewVersionId: 0,
      page,
      pageSize: 50,
    });
  }
  async snapshotHistory(sessionId: string, page: number, pageSize: number) {
    const response = parseWire(
      snapshotHistoryPageSchema,
      await this.client.call('/api/uxa-center/agent/SessionSnapshot/pageQuerySessionSnapshotHistoryV2', {
        sessionId,
        previewVersionId: 0,
        page,
        pageSize,
      }),
    );
    // Zod 对象只保留白名单字段，剔除 messageExtra 和其他未声明的内部数据。
    return Array.isArray(response)
      ? { items: response, total: null }
      : { items: response.data, total: response.totalCount };
  }
  async parallel(
    sessionId: string,
    preReplyMessageId: string,
    withStartMessage = false,
    withConsumedCredits = false,
  ): Promise<JsonObject> {
    return object(
      await this.client.call(`${PREFIX}/queryAllParallelInfos`, {
        sessionId,
        preReplyMessageId,
        withStartMessage,
        ...(withConsumedCredits ? { withConsumedCredits: true } : {}),
      }),
    );
  }
  async userFreeQuota(sessionId?: string, timeoutMs?: number): Promise<Array<UserFreeQuotaItem>> {
    const response = await this.client.request(
      `${PREFIX}/queryUserFreeQuota`,
      sessionId ? { sessionId } : {},
      { timeoutMs, retryRead: timeoutMs === undefined },
    );
    return parseWire(userFreeQuotaSchema, response.data).items;
  }
  async designerFreeRemaining(sessionId: string): Promise<number> {
    const response = object(await this.client.call(`${PREFIX}/querySessionFreeQuota`, { sessionId }));
    const item = list(response.items)
      .map(object)
      .find((item) => item.quotaKey === 'free_round:stage2_designer');
    if (
      !item ||
      typeof item.remaining !== 'number' ||
      !Number.isInteger(item.remaining) ||
      item.remaining < 0
    )
      throw new CliError(
        'PROTOCOL_ERROR',
        '免费额度查询未返回高级设计师额度，无法判断本次预计免费或付费；请勿按付费或免费继续操作',
      );
    return item.remaining;
  }
  async attachments(sessionId: string, names: Array<string> = []): Promise<Array<JsonObject>> {
    const response = await this.client.call(`${PREFIX}/querySessionAttachmentsExcludeInternalAndCompiled`, {
      sessionId,
      filenamesForAttachmentContent: names,
      withContent: names.length > 0,
    });
    return list(response)
      .map(object)
      .filter((item) => {
        const name = text(item.name) ?? '';
        return (
          !!name &&
          !name
            .split('/')
            .some((part) => /^(?:internal|compiled|\.superun|\._shared_|\.env(?:\..*)?)$/.test(part))
        );
      })
      .map((item) => ({
        name: item.name,
        type: item.type,
        size: item.size,
        ...(names.includes(String(item.name)) ? { content: item.content } : {}),
      }));
  }
  async features(sessionId: string, replyMessageId?: string): Promise<Array<JsonObject>> {
    const raw = await this.client.call(`${PREFIX}/queryAttachment`, {
      sessionId,
      name: 'internal/features.json',
      replyMessageId,
    });
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      return list(JSON.parse(raw))
        .map(object)
        .filter((item) => typeof item.title === 'string');
    } catch {
      return [];
    }
  }
}
