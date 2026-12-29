/** 智能体工厂 BFF 管理接口与工作台短效凭证交换。 */
import { randomUUID } from 'node:crypto';
import type { ApiClient } from '../transport/api-client.js';
import { CliError } from '../output/exit-codes.js';
import { object, text } from '../contracts/value.js';
import { stateDirectory } from '../config/state-directory.js';
import { InteractionDraftStore, fingerprint } from '../interactions/draft-store.js';

const TEMPLATE_PREFIX = '/api/uxa-center/agent/BotTemplateManagement';
const BOT_PREFIX = '/api/uxa-center/agent/BotManagement';
const BILL_PREFIX = '/api/uxa-center/ecommerce/TokenBalance';
const ACCOUNT_PREFIX = '/api/uxa-center/support/UserAccount';

const EXTERNAL_MCP_STATES = new Set([
  'NOT_CONFIGURED',
  'WAITING_PROJECT',
  'PROVISIONING',
  'VERIFYING',
  'READY',
  'FAILED',
  'DISABLED',
] as const);

export type BotExternalMcpState =
  'NOT_CONFIGURED' | 'WAITING_PROJECT' | 'PROVISIONING' | 'VERIFYING' | 'READY' | 'FAILED' | 'DISABLED';

export type BotExternalMcpStatus = {
  state: BotExternalMcpState;
  stage?: string;
  retryable: boolean;
  errorCode?: string;
  mcpUrl?: string;
};

const ALLOWED_EXTERNAL_MCP_ORIGINS = new Set(['https://gateway.superun.com']);

/** 严格校验外部托管 MCP 地址与目标 Bot 绑定一致，拒绝 URL 规范化绕过。 */
export function isValidHostedMcpUrl(url: string | undefined, botId: string | undefined): url is string {
  if (!url || !botId || !isBotId(botId)) return false;
  if (!/^https:\/\//i.test(url) || /[\s\\?#@]/.test(url) || url.includes('..')) return false;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      !ALLOWED_EXTERNAL_MCP_ORIGINS.has(parsed.origin) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    const rawPathStart = url.indexOf('/', 'https://'.length);
    const rawPath = rawPathStart === -1 ? '' : url.slice(rawPathStart);
    const expectedPath = `/bot-runtime/mcp/bots/${botId}`;
    return rawPath === expectedPath && parsed.pathname === expectedPath;
  } catch {
    return false;
  }
}

export type BotTemporaryCredential = {
  key: string;
  expiresAt: number;
};

export type BotSkillSummary = {
  key: string;
  name?: string;
  content?: string;
  contentSha256?: string;
  enabled?: boolean;
  skillId?: string;
  version?: string;
  fileCount?: number;
  files?: Array<{ path: string; size?: number; isText?: boolean; mimeType?: string }>;
};

export type BotRoutineSummary = {
  routineId?: string;
  key?: string;
  name?: string;
  enabled?: boolean;
  triggerType?: string;
  cronExpression?: string;
  timeZone?: string;
  instructions?: string;
  groupId?: string;
};

export type BotResourceBinding = {
  resourceType?: string;
  resourceKey?: string;
  instanceId?: string;
  [key: string]: unknown;
};

export type BotConfig = {
  schemaVersion?: number;
  name?: string;
  description?: string;
  instructions?: string;
  model?: string;
  modelId?: string;
  skills?: BotSkillSummary[];
  connectors?: Array<{
    key?: string;
    connectorId?: string;
    enabled?: boolean;
    type?: string;
    url?: string;
    command?: string;
    [key: string]: unknown;
  }>;
  memory?: {
    enabled?: boolean;
    personalEnabled?: boolean;
    storeId?: string;
    initialEntries?: string[];
  };
  knowledge?: {
    enabled?: boolean;
    libraryIds?: string[];
  };
  knowledgeBase?: {
    enabled?: boolean;
    documents?: unknown[];
  };
  routines?: BotRoutineSummary[];
  pluginMcps?: string[];
  cloudComputer?: {
    enabled?: boolean;
    [key: string]: unknown;
  };
  resourceBindings?: BotResourceBinding[];
  runtimeBinding?: {
    memoryStoreId?: string;
    knowledgeLibraryId?: string;
    agentId?: string;
    environmentId?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type BotRecord = {
  botId: string;
  botKind?: string;
  groupId?: string;
  name?: string;
  description?: string;
  sessionId?: string;
  workspaceId?: string | number | null;
  availablePluginMcps?: string[];
  availableModels?: string[];
  draftRevision?: number;
  publishedRevision?: number;
  appliedRevision?: number;
  version?: number;
  archived?: boolean;
  config?: BotConfig;
  factoryProfile?: Record<string, unknown>;
  createdAt?: number | string;
  updatedAt?: number | string;
  [key: string]: unknown;
};

export type BotGroupRecord = {
  groupId: string;
  name?: string;
  description?: string;
  instructions?: string;
  sessionId?: string;
  leaderBotId?: string;
  memberBotIds?: string[];
  workspaceId?: string | number | null;
  version?: number;
  leaderVersion?: number;
  archived?: boolean;
  avatar?: Record<string, unknown>;
  createdAt?: number | string;
  updatedAt?: number | string;
  [key: string]: unknown;
};

export type LinkedTemplateSummary = {
  templateId: string;
  templateKind?: 'STANDARD' | 'GROUP';
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  version?: number;
  draftRevision?: number;
  publishedRevision?: number;
  openToOthers?: boolean;
  sourceBotId?: string;
};

export type BotPageResult<T> = {
  items: T[];
  total: number;
  pageNumber: number;
  pageSize: number;
};

export type ResolvedBotTarget =
  | { kind: 'bot'; targetId: string; botId: string; sessionId?: string; bot: BotRecord }
  | {
      kind: 'group';
      targetId: string;
      groupId: string;
      botId: string;
      sessionId?: string;
      group: BotGroupRecord;
      leaderBot?: BotRecord;
    };

export function isBotId(value: string): boolean {
  return /^bot_[a-f0-9]{32}$/.test(value);
}

export function isGroupId(value: string): boolean {
  return /^grp_[a-f0-9]{32}$/.test(value);
}

export function isTemplateId(value: string): boolean {
  return /^btpl_[a-f0-9]{32}$/.test(value);
}

export function isFactoryTargetId(value: string): boolean {
  return isBotId(value) || isGroupId(value);
}

function normalizePage<T>(
  raw: unknown,
  pageNumber: number,
  pageSize: number,
  resourceLabel: string,
): BotPageResult<T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError('PROTOCOL_ERROR', `${resourceLabel}分页响应格式无效（非对象）`);
  }
  const record = object(raw);
  const items = Array.isArray(record.items)
    ? (record.items as T[])
    : Array.isArray(record.list)
      ? (record.list as T[])
      : Array.isArray(record.records)
        ? (record.records as T[])
        : undefined;
  if (!items) {
    throw new CliError('PROTOCOL_ERROR', `${resourceLabel}分页响应缺少有效的 items 列表字段`, {
      pageNumber,
      pageSize,
    });
  }
  if (typeof record.total !== 'number' || !Number.isSafeInteger(record.total) || record.total < 0) {
    throw new CliError('PROTOCOL_ERROR', `${resourceLabel}分页响应缺少有效的 total 总数字段`, {
      pageNumber,
      pageSize,
    });
  }
  if (items.length > record.total) {
    throw new CliError(
      'PROTOCOL_ERROR',
      `${resourceLabel}分页响应条数（${items.length}）超出 total（${record.total}）`,
      {
        pageNumber,
        pageSize,
      },
    );
  }
  return {
    items,
    total: record.total,
    pageNumber: typeof record.pageNumber === 'number' ? record.pageNumber : pageNumber,
    pageSize: typeof record.pageSize === 'number' ? record.pageSize : pageSize,
  };
}

/** @author xiuyu.yi */
export class BotManagementApi {
  constructor(
    readonly client: ApiClient,
    private readonly options: {
      onSecretIssued?: (secret: string) => void;
      stateDir?: string;
    } = {},
  ) {}

  withSignal(signal: AbortSignal): BotManagementApi {
    return new BotManagementApi(this.client.withSignal(signal), this.options);
  }

  private getTemplateLockStore(): InteractionDraftStore {
    const scope = fingerprint([this.client.config.endpoint, 'template-publish']);
    return new InteractionDraftStore(scope, this.options.stateDir ?? stateDirectory('factory'));
  }

  async queryCurrentUserCode(): Promise<string> {
    const account = object(await this.client.call(`${ACCOUNT_PREFIX}/queryAccount`, { product: 13 }));
    const userCode = text(account.userCode);
    if (!userCode) {
      throw new CliError('PROTOCOL_ERROR', '无法确认当前登录身份，未读取或修改智能体工厂本地状态');
    }
    return userCode;
  }

  async queryLinkedTemplate(sourceBotId: string): Promise<LinkedTemplateSummary | undefined> {
    const page = object(
      await this.client.call(`${TEMPLATE_PREFIX}/listTemplates`, {
        scope: 'OWNED',
        sourceBotId,
        includeArchived: false,
        search: '',
        pageNumber: 1,
        pageSize: 10,
      }),
    );
    if (!Array.isArray(page.items) || (page.items.length === 0 && Number(page.total) > 0)) {
      throw new CliError('PROTOCOL_ERROR', '关联模板列表不完整，无法判断关联状态');
    }
    if (!page.items.length) return undefined;
    if (page.items.length > 1 || Number(page.total) > 1) {
      throw new CliError(
        'BUSINESS_ERROR',
        '检测到当前来源智能体关联了多条未归档模板，无法消除更新目标歧义，请先在工作台归档多余模板后再发布',
        { sourceBotId, matchedCount: Math.max(page.items.length, Number(page.total) || 0) },
      );
    }
    const item = object(page.items[0]);
    if (
      item.sourceBotId !== sourceBotId ||
      !isTemplateId(String(item.templateId)) ||
      typeof item.version !== 'number' ||
      !Number.isSafeInteger(item.version) ||
      item.version < 1
    ) {
      throw new CliError('PROTOCOL_ERROR', '关联模板的来源、标识或版本无效');
    }
    return {
      templateId: String(item.templateId),
      ...(item.templateKind === 'GROUP' || item.templateKind === 'STANDARD'
        ? { templateKind: item.templateKind }
        : {}),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.category === 'string' ? { category: item.category } : {}),
      ...(Array.isArray(item.tags)
        ? { tags: item.tags.filter((t): t is string => typeof t === 'string') }
        : {}),
      version: item.version,
      ...(typeof item.draftRevision === 'number' ? { draftRevision: item.draftRevision } : {}),
      ...(typeof item.publishedRevision === 'number' ? { publishedRevision: item.publishedRevision } : {}),
      ...(typeof item.openToOthers === 'boolean' ? { openToOthers: item.openToOthers } : {}),
      sourceBotId,
    };
  }

  /**
   * 将单智能体（bot_）或指挥官小队（grp_，自动取 leaderBotId 打包 GROUP 小队模板）导出或更新并正式发布为模板。
   */
  async publishTemplateFromTarget(
    targetId: string,
    openToOthers: boolean,
    options: {
      changelog?: string;
      name?: string;
      description?: string;
      category?: string;
      tags?: string[];
      expectedLinkedTemplateId?: string | null;
      expectedLinkedTemplateVersion?: number | null;
    } = {},
  ) {
    const target = await this.resolveTarget(targetId, false);
    const sourceBotId = target.botId;
    const expectedKind = target.kind === 'group' ? 'GROUP' : 'STANDARD';
    return this.getTemplateLockStore().locked(`tpl:${sourceBotId}`, async () => {
      const linked = await this.queryLinkedTemplate(sourceBotId);
      if (options.expectedLinkedTemplateVersion !== undefined) {
        if (options.expectedLinkedTemplateVersion === null) {
          if (linked) {
            throw new CliError(
              'BUSINESS_ERROR',
              '关联模板状态已在其他会话中变更（当前已存在关联模板），请重新打开模板发布面板确认后再提交',
              { staleCard: true, linkedTemplateId: linked.templateId, linkedVersion: linked.version },
            );
          }
        } else if (
          !linked ||
          linked.version !== options.expectedLinkedTemplateVersion ||
          (options.expectedLinkedTemplateId && linked.templateId !== options.expectedLinkedTemplateId)
        ) {
          throw new CliError(
            'BUSINESS_ERROR',
            '关联模板版本已变更，已拒绝使用过期的发布卡片覆盖最新可见性，请刷新后重新选择',
            {
              staleCard: true,
              expectedVersion: options.expectedLinkedTemplateVersion,
              currentVersion: linked?.version ?? null,
            },
          );
        }
      }
      const effectiveName = options.name?.trim() || linked?.name;
      const effectiveDesc = options.description?.trim() || linked?.description;
      const saved = object(
        await this.client.call(
          `${TEMPLATE_PREFIX}/exportBotToTemplate`,
          {
            botId: sourceBotId,
            ...(linked ? { templateId: linked.templateId, expectedVersion: linked.version } : {}),
            ...(effectiveName ? { name: effectiveName } : {}),
            ...(effectiveDesc ? { description: effectiveDesc } : {}),
            category: options.category?.trim() || linked?.category || 'Interesting App',
            tags: options.tags ?? linked?.tags ?? [],
            ...(options.changelog?.trim() ? { changelog: options.changelog.trim() } : {}),
            openToOthers,
            publish: true,
          },
          true,
        ),
      );
      if (
        !isTemplateId(String(saved.templateId)) ||
        (linked && saved.templateId !== linked.templateId) ||
        saved.sourceBotId !== sourceBotId ||
        typeof saved.publishedRevision !== 'number' ||
        saved.publishedRevision <= 0 ||
        saved.publishedRevision !== saved.draftRevision ||
        (linked && saved.publishedRevision <= Number(linked.draftRevision ?? 0)) ||
        saved.openToOthers !== openToOthers ||
        saved.templateKind !== expectedKind
      ) {
        throw new CliError(
          'OUTCOME_UNKNOWN',
          '发布回执与目标模板、模板类型、修订号或可见性不符，请先核对模板状态',
          {
            targetId,
            sourceBotId,
            templateId: saved.templateId ?? linked?.templateId,
            expectedTemplateKind: expectedKind,
            actualTemplateKind: saved.templateKind,
            retryable: false,
          },
        );
      }
      if (!linked) {
        let postCheck: Record<string, unknown>;
        try {
          const rawPost = await this.client.call(`${TEMPLATE_PREFIX}/listTemplates`, {
            scope: 'OWNED',
            sourceBotId,
            includeArchived: false,
            search: '',
            pageNumber: 1,
            pageSize: 10,
          });
          if (!rawPost || typeof rawPost !== 'object' || Array.isArray(rawPost)) {
            throw new Error('关联模板复查响应不是有效对象');
          }
          postCheck = object(rawPost);
        } catch (verifyErr) {
          const verifyReason = verifyErr instanceof Error ? verifyErr.message : '关联模板列表复查失败';
          throw new CliError(
            'OUTCOME_UNKNOWN',
            `模板首次发布已返回（ID: ${String(saved.templateId)}），但发布后唯一性复查失败（${verifyReason}）；请勿盲目重复发布，先在工作台核对关联模板`,
            {
              targetId,
              sourceBotId,
              templateId: String(saved.templateId),
              publishedRevision: saved.publishedRevision,
              retryable: false,
            },
          );
        }
        const postItems = Array.isArray(postCheck.items) ? postCheck.items : undefined;
        const postTotal = typeof postCheck.total === 'number' ? postCheck.total : undefined;
        if (!postItems || postTotal === undefined || !Number.isSafeInteger(postTotal) || postTotal < 0) {
          throw new CliError(
            'OUTCOME_UNKNOWN',
            `模板首次发布已返回（ID: ${String(saved.templateId)}），但发布后复查响应字段不完整；请先核对模板状态，勿重复发布`,
            {
              targetId,
              sourceBotId,
              templateId: String(saved.templateId),
              publishedRevision: saved.publishedRevision,
              retryable: false,
            },
          );
        }
        if (postItems.length > 1 || postTotal > 1) {
          throw new CliError(
            'OUTCOME_UNKNOWN',
            '首次发布后检测到存在多条同源关联模板（可能由跨终端并发首次发布产生），请先在工作台归档重复模板后再执行更新',
            {
              targetId,
              sourceBotId,
              templateId: String(saved.templateId),
              publishedRevision: saved.publishedRevision,
              matchedTemplateIds: postItems.map((entry) => object(entry).templateId).filter(Boolean),
              retryable: false,
            },
          );
        }
        const onlyItem = postItems.length === 1 ? object(postItems[0]) : undefined;
        if (
          !onlyItem ||
          postTotal !== 1 ||
          onlyItem.templateId !== saved.templateId ||
          onlyItem.sourceBotId !== sourceBotId
        ) {
          throw new CliError(
            'OUTCOME_UNKNOWN',
            `模板首次发布已返回（ID: ${String(saved.templateId)}），但复查未匹配到唯一同源模板记录；请先核对模板状态，勿重复发布`,
            {
              targetId,
              sourceBotId,
              templateId: String(saved.templateId),
              publishedRevision: saved.publishedRevision,
              observedTemplateId: onlyItem?.templateId ?? null,
              observedSourceBotId: onlyItem?.sourceBotId ?? null,
              observedCount: postItems.length,
              retryable: false,
            },
          );
        }
      }

      return {
        targetId,
        targetKind: target.kind,
        sourceBotId,
        templateId: String(saved.templateId),
        templateKind: expectedKind as 'GROUP' | 'STANDARD',
        publishedRevision: saved.publishedRevision,
        openToOthers,
        operation: linked ? ('UPDATED' as const) : ('CREATED' as const),
      };
    });
  }

  async listBots(
    options: {
      search?: string;
      includeArchived?: boolean;
      withConfig?: boolean;
      withSimpleConfig?: boolean;
      pageNumber?: number;
      pageSize?: number;
    } = {},
  ): Promise<BotPageResult<BotRecord>> {
    const pageNumber = options.pageNumber ?? 1;
    const pageSize = options.pageSize ?? 50;
    const raw = await this.client.call(`${BOT_PREFIX}/listBots`, {
      search: options.search ?? '',
      includeArchived: options.includeArchived ?? false,
      withSimpleConfig: options.withSimpleConfig ?? true,
      ...(options.withConfig ? { withConfig: true } : {}),
      pageNumber,
      pageSize,
    });
    return normalizePage<BotRecord>(raw, pageNumber, pageSize, '智能体');
  }

  /** 自动按每页 50 条（对齐 uxa-center size <= 50 上限）翻页拉取全部智能体；若分页异常截断则显式报错拒绝残缺列表。 */
  async listAllBots(
    options: {
      search?: string;
      includeArchived?: boolean;
      withConfig?: boolean;
      withSimpleConfig?: boolean;
    } = {},
  ): Promise<BotRecord[]> {
    const pageSize = 50;
    const all: BotRecord[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;
    for (let pageNumber = 1; ; pageNumber++) {
      if (pageNumber > 2000) {
        throw new CliError(
          'PROTOCOL_ERROR',
          '智能体列表分页超过安全上限（>100,000 条），已中止以避免残缺数据覆盖',
        );
      }
      const page = await this.listBots({ ...options, pageNumber, pageSize });
      if (expectedTotal === undefined) {
        expectedTotal = page.total;
      } else if (page.total === 0 && expectedTotal > 0) {
        throw new CliError(
          'PROTOCOL_ERROR',
          `智能体列表第 ${pageNumber} 页返回异常总数 0（首页总数 ${expectedTotal}），已拒绝使用残缺列表`,
        );
      } else if (page.total > expectedTotal) {
        expectedTotal = page.total;
      }
      let addedOnPage = 0;
      for (const item of page.items) {
        if (!item?.botId) {
          throw new CliError('PROTOCOL_ERROR', `智能体列表第 ${pageNumber} 页存在缺少 botId 的记录`);
        }
        if (!seen.has(item.botId)) {
          seen.add(item.botId);
          all.push(item);
          addedOnPage++;
        }
      }
      if (all.length >= expectedTotal) break;
      if (page.items.length === 0 || addedOnPage === 0) {
        throw new CliError(
          'PROTOCOL_ERROR',
          `智能体分页返回异常空页或重复页（已读 ${all.length} / 总计 ${expectedTotal}），已拒绝使用不完整列表`,
        );
      }
    }
    return all;
  }

  async getBot(botId: string): Promise<BotRecord> {
    const raw = await this.client.call(`${BOT_PREFIX}/queryBot`, { botId });
    const record = object(raw) as BotRecord;
    if (!record.botId) throw new CliError('BUSINESS_ERROR', `未找到智能体 ${botId}`);
    return record;
  }

  async createBot(input: { name: string; workspaceId?: string; requestId?: string }): Promise<BotRecord> {
    const raw = await this.client.call(
      `${BOT_PREFIX}/createBot`,
      {
        name: input.name,
        requestId: input.requestId ?? `cli_${randomUUID().replace(/-/g, '')}`,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      true,
    );
    const record = object(raw) as BotRecord;
    if (!isBotId(record.botId)) {
      throw new CliError(
        'OUTCOME_UNKNOWN',
        '创建智能体请求已返回，但回执缺少有效 botId，请先通过 factory list 核对，勿重复创建',
        { retryable: false },
      );
    }
    return record;
  }

  async patchBot(botId: string, expectedVersion: number, patch: Partial<BotConfig>): Promise<BotRecord> {
    const raw = await this.client.call(
      `${BOT_PREFIX}/patchBot`,
      {
        botId,
        expectedVersion,
        patch,
      },
      true,
    );
    const record = object(raw) as BotRecord;
    if (!record.botId)
      throw new CliError('OUTCOME_UNKNOWN', '配置写入已返回，但回执缺少智能体数据，请重新读取核对');
    return record;
  }

  async saveBot(input: {
    botId: string;
    expectedVersion: number;
    config: BotConfig;
    workspaceId?: string;
  }): Promise<BotRecord> {
    const raw = await this.client.call(
      `${BOT_PREFIX}/saveBot`,
      {
        botId: input.botId,
        expectedVersion: input.expectedVersion,
        config: input.config,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      true,
    );
    const record = object(raw) as BotRecord;
    if (!record.botId)
      throw new CliError('OUTCOME_UNKNOWN', '保存设定已返回，但回执缺少智能体数据，请重新读取核对');
    return record;
  }

  async setBotArchived(botId: string, expectedVersion: number, archived: boolean): Promise<BotRecord> {
    const raw = await this.client.call(
      `${BOT_PREFIX}/setBotArchived`,
      { botId, expectedVersion, archived },
      true,
    );
    return object(raw) as BotRecord;
  }

  async listGroups(
    options: {
      search?: string;
      includeArchived?: boolean;
      pageNumber?: number;
      pageSize?: number;
    } = {},
  ): Promise<BotPageResult<BotGroupRecord>> {
    const pageNumber = options.pageNumber ?? 1;
    const pageSize = options.pageSize ?? 50;
    const raw = await this.client.call(`${BOT_PREFIX}/listGroups`, {
      search: options.search ?? '',
      includeArchived: options.includeArchived ?? false,
      pageNumber,
      pageSize,
    });
    return normalizePage<BotGroupRecord>(raw, pageNumber, pageSize, '指挥官小队');
  }

  /** 自动按每页 50 条（对齐 uxa-center size <= 50 上限）翻页拉取全部指挥官小队；若分页异常截断则显式报错。 */
  async listAllGroups(
    options: {
      search?: string;
      includeArchived?: boolean;
    } = {},
  ): Promise<BotGroupRecord[]> {
    const pageSize = 50;
    const all: BotGroupRecord[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;
    for (let pageNumber = 1; ; pageNumber++) {
      if (pageNumber > 2000) {
        throw new CliError('PROTOCOL_ERROR', '指挥官小队列表分页超过安全上限，已中止读取');
      }
      const page = await this.listGroups({ ...options, pageNumber, pageSize });
      if (expectedTotal === undefined) {
        expectedTotal = page.total;
      } else if (page.total === 0 && expectedTotal > 0) {
        throw new CliError(
          'PROTOCOL_ERROR',
          `小队列表第 ${pageNumber} 页返回异常总数 0（首页总数 ${expectedTotal}），已拒绝使用残缺列表`,
        );
      } else if (page.total > expectedTotal) {
        expectedTotal = page.total;
      }
      let addedOnPage = 0;
      for (const item of page.items) {
        if (!item?.groupId) {
          throw new CliError('PROTOCOL_ERROR', `小队列表第 ${pageNumber} 页存在缺少 groupId 的记录`);
        }
        if (!seen.has(item.groupId)) {
          seen.add(item.groupId);
          all.push(item);
          addedOnPage++;
        }
      }
      if (all.length >= expectedTotal) break;
      if (page.items.length === 0 || addedOnPage === 0) {
        throw new CliError(
          'PROTOCOL_ERROR',
          `小队分页返回异常空页或重复页（已读 ${all.length} / 总计 ${expectedTotal}），已拒绝使用不完整列表`,
        );
      }
    }
    return all;
  }

  async getGroup(groupId: string): Promise<BotGroupRecord> {
    const raw = await this.client.call(`${BOT_PREFIX}/queryGroup`, { groupId });
    const record = object(raw) as BotGroupRecord;
    if (!record.groupId) throw new CliError('BUSINESS_ERROR', `未找到指挥官小队 ${groupId}`);
    return record;
  }

  async createGroup(input: {
    name: string;
    description?: string;
    memberBotIds: string[];
    workspaceId?: string;
    requestId?: string;
  }): Promise<BotGroupRecord> {
    const raw = await this.client.call(
      `${BOT_PREFIX}/createGroup`,
      {
        name: input.name,
        requestId: input.requestId ?? `cli_${randomUUID().replace(/-/g, '')}`,
        memberBotIds: input.memberBotIds,
        ...(input.description ? { description: input.description } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      true,
    );
    const record = object(raw) as BotGroupRecord;
    if (!isGroupId(record.groupId)) {
      throw new CliError(
        'OUTCOME_UNKNOWN',
        '创建指挥官小队请求已返回，但回执缺少有效 groupId，请先通过 factory list 核对，勿重复创建',
        { retryable: false },
      );
    }
    return record;
  }

  async saveGroup(input: {
    groupId: string;
    expectedVersion: number;
    name?: string;
    description?: string;
    instructions?: string;
    memberBotIds?: string[];
    workspaceId?: string;
  }): Promise<BotGroupRecord> {
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new CliError('PROTOCOL_ERROR', '保存小队配置缺少有效的 expectedVersion，已停止覆盖写入');
    }
    const raw = await this.client.call(`${BOT_PREFIX}/saveGroup`, input, true);
    const record = object(raw) as BotGroupRecord;
    if (!record.groupId) {
      throw new CliError('OUTCOME_UNKNOWN', '保存小队已返回，但回执缺少小队数据，请重新查询核对');
    }
    return record;
  }

  async setGroupArchived(groupId: string, archived: boolean): Promise<BotGroupRecord> {
    const raw = await this.client.call(`${BOT_PREFIX}/setGroupArchived`, { groupId, archived }, true);
    return object(raw) as BotGroupRecord;
  }

  async pageUsageBills(
    sessionId: string,
    options: { workspaceId?: string | number | null; scrollId?: string; size?: number } = {},
  ): Promise<unknown> {
    const rawSize = options.size ?? 20;
    const size = Number.isInteger(rawSize) ? Math.min(100, Math.max(1, rawSize)) : 20;
    return this.client.call(`${BILL_PREFIX}/pageBill`, {
      currency: 'GLOW_TOKEN',
      sessionId,
      ...(options.workspaceId && String(options.workspaceId) !== '0'
        ? { workspaceId: options.workspaceId }
        : {}),
      scrollQuery: {
        size,
        ...(options.scrollId ? { scrollId: options.scrollId } : {}),
      },
    });
  }

  async listSessionIdentities(botId: string, sessionIds: string[]): Promise<Record<string, unknown>> {
    const raw = await this.client.call(`${BOT_PREFIX}/listSessionIdentities`, { botId, sessionIds });
    return object(raw);
  }

  /**
   * 换取 1 小时有效的短效工作台凭证（bot_ik_...），仅内存持有、不落盘。
   * setup / 知识库 / 小队 setup 不传 trialTargetId；试聊传目标 botId 或 groupId。
   */
  async exchangeWorkbenchKey(trialTargetId?: string): Promise<BotTemporaryCredential> {
    if (trialTargetId !== undefined && !isBotId(trialTargetId) && !isGroupId(trialTargetId)) {
      throw new CliError('INVALID_ARGUMENT', '试用凭证目标必须是有效的 bot_ 或 grp_ ID');
    }
    const path =
      trialTargetId === undefined
        ? '/web-api/bot-studio/credentials'
        : `/web-api/bot-studio/credentials/trial/${encodeURIComponent(trialTargetId)}`;
    const response = await this.client.request(path, {}, { method: 'POST', native: true, retryRead: true });
    const data = object(response.data);
    const key = text(data.key);
    const expiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 3_600_000;
    if (!key || !key.startsWith('bot_ik_')) {
      throw new CliError('PROTOCOL_ERROR', '未能从 Glow BFF 获取有效的智能体工作台临时凭证');
    }
    this.options.onSecretIssued?.(key);
    return { key, expiresAt };
  }

  /**
   * 统一解析单智能体（bot_...）或指挥官小队（grp_...），能力与配置自动定位至自身或 leaderBotId。
   */
  async resolveTarget(targetId: string, loadLeaderBot = true): Promise<ResolvedBotTarget> {
    if (isBotId(targetId)) {
      const bot = await this.getBot(targetId);
      return { kind: 'bot', targetId, botId: bot.botId, sessionId: bot.sessionId, bot };
    }
    if (isGroupId(targetId)) {
      const group = await this.getGroup(targetId);
      const leaderBotId = group.leaderBotId;
      if (!leaderBotId || !isBotId(leaderBotId)) {
        throw new CliError('BUSINESS_ERROR', `指挥官小队 ${targetId} 缺少有效的 leaderBotId`);
      }
      const leaderBot = loadLeaderBot ? await this.getBot(leaderBotId) : undefined;
      return {
        kind: 'group',
        targetId,
        groupId: group.groupId,
        botId: leaderBotId,
        sessionId: group.sessionId,
        group,
        leaderBot,
      };
    }
    throw new CliError('INVALID_ARGUMENT', '目标 ID 必须以 bot_ 或 grp_ 开头（后接 32 位小写十六进制字符）');
  }

  private parseExternalMcpStatus(raw: unknown, botId: string): BotExternalMcpStatus {
    const data = object(raw);
    const state = text(data.state) as BotExternalMcpState | undefined;
    if (!state || !EXTERNAL_MCP_STATES.has(state)) {
      throw new CliError('PROTOCOL_ERROR', '外部 MCP 状态返回结构无效');
    }
    const status: BotExternalMcpStatus = {
      state,
      retryable: data.retryable === true,
    };
    const stage = text(data.stage);
    if (stage) status.stage = stage;
    const errorCode = text(data.errorCode);
    if (errorCode) status.errorCode = errorCode;
    if (state === 'READY') {
      const mcpUrl = text(data.mcpUrl);
      if (!isValidHostedMcpUrl(mcpUrl, botId)) {
        throw new CliError('PROTOCOL_ERROR', '外部 MCP 就绪回执缺少有效的绑定地址');
      }
      status.mcpUrl = mcpUrl;
    }
    return status;
  }

  /** 只读查询单智能体或小队指挥官的外部托管 MCP 开通状态。 */
  async queryBotExternalMcpStatus(
    botId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BotExternalMcpStatus> {
    if (!isBotId(botId)) {
      throw new CliError('INVALID_ARGUMENT', '查询外部 MCP 状态的 botId 格式无效');
    }
    const res = await this.client.request(
      `${BOT_PREFIX}/queryBotExternalMcpStatus`,
      { botId },
      { write: false, retryRead: true, timeoutMs: options.timeoutMs },
    );
    return this.parseExternalMcpStatus(res.data, botId);
  }

  /** 按需首次触发外部托管 MCP 开通或重试可恢复的失败阶段。 */
  async retryBotExternalMcp(
    botId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BotExternalMcpStatus> {
    if (!isBotId(botId)) {
      throw new CliError('INVALID_ARGUMENT', '触发外部 MCP 开通的 botId 格式无效');
    }
    const res = await this.client.request(
      `${BOT_PREFIX}/retryBotExternalMcp`,
      { botId },
      { write: true, retryRead: false, timeoutMs: options.timeoutMs },
    );
    return this.parseExternalMcpStatus(res.data, botId);
  }
}
