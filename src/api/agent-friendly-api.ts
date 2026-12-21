/** Agent 友好的只读状态、发布状态校验与公开接入参数。@author xiuyu.yi */
import { z } from 'zod';
import type { ApiClient } from '../transport/api-client.js';
import { getHostingDomainByRegion, getSuperunHostingDomain } from '../config/runtime-config.js';
import { parseWire } from '../contracts/node-wire.js';
import { CliError } from '../output/exit-codes.js';
import type { ManagedAgentFriendlyMaterial } from './auto-mode-api.js';

export const AGENT_FRIENDLY_SKILL_ID = 'skill.superun_mcp.integrate';
export const LEGACY_AGENT_FRIENDLY_SKILL_ID = 'superun.superun-cli.integrate';

export type AgentProjectMode = 'static_only' | 'hybrid';
export type AgentFriendlyEnvironment = 'production' | 'debug';
export type AgentPublicationStatus = 'published' | 'unpublished' | 'unavailable' | 'domainUnavailable';

export type AgentPublicationCheck = {
  publicationStatus: AgentPublicationStatus;
  publishedOrigin: string;
  publishedSupabaseUrl?: string;
  isUnpublished: boolean;
  hasUnpublishedVersion: boolean;
  useDemoEnvironment: boolean;
};

/** 经完整性校验的全托管验收留存接入参数；整套字段严格来自同一份留存资料。 */
export type ManagedAcceptedSetup =
  | {
      projectMode: 'static_only';
      appName: string;
    }
  | {
      projectMode: 'hybrid';
      appName: string;
      supabaseUrl: string;
      anonKey: string;
    };

export type AgentFriendlyConnection =
  | {
      projectMode: 'static_only';
      environment: AgentFriendlyEnvironment;
      appName: string;
      sessionId: string;
      contentUrl: string;
      skillUrl: string;
    }
  | {
      projectMode: 'hybrid';
      environment: AgentFriendlyEnvironment;
      appName: string;
      sessionId: string;
      supabaseUrl: string;
      anonKey: string;
      debugSupabaseUrl?: string;
      debugAnonKey?: string;
      isolated?: boolean;
      manifestUrl: string;
    };

export type ResolvedDebugSupabaseConnection = {
  status: 'ready' | 'debugNotReady' | 'configInvalid';
  baseSupabaseUrl: string;
  baseAnonKey: string;
  debugSupabaseUrl: string;
  debugAnonKey: string;
  isolated: boolean;
  generation?: number;
};

const PREFIX = '/api/uxa-center/agent/AgentQuery';
const URL_KEYS = ['VITE_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'PUBLIC_SUPABASE_URL', 'SUPABASE_URL'];
const ANON_KEYS = [
  'VITE_SUPABASE_PUBLISHABLE_KEY',
  'VITE_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
];
const PUBLIC_SUPABASE_URL = /^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/;
const CONTENT_REF_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_PUBLIC_ASSET_BYTES = 2 * 1024 * 1024;

const publishLogSchema = z.object({
  publishUrl: z.string().nullish(),
  supabaseUrl: z.string().nullish(),
  deploymentNode: z.string().nullish(),
  targetRegion: z.string().nullish(),
  unPublishedVersion: z.unknown().nullish(),
  publishedVersions: z
    .array(
      z
        .object({
          deployStatus: z.number().nullish(),
        })
        .passthrough(),
    )
    .nullish(),
});

const isolatedDebugSchema = z.object({
  enabled: z.boolean().nullish(),
  generation: z.number().nullish(),
  intent: z.enum(['ENABLED', 'SUSPENDED', 'DISABLED', 'PURGED']).nullish(),
  canUse: z.boolean().nullish(),
  canOperateTestData: z.boolean().nullish(),
  clusterType: z.string().nullish(),
  status: z.string().nullish(),
  debugRuntimeUrl: z.string().nullish(),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 校验 content.json 的 schemaVersion 与有效内容项。 */
export function isValidProjectContent(value: unknown): boolean {
  if (!isPlainRecord(value) || value.schemaVersion !== 1) return false;
  if (value.datasets !== undefined && !Array.isArray(value.datasets)) return false;
  if (value.publicAssets !== undefined && !Array.isArray(value.publicAssets)) return false;
  const datasets = Array.isArray(value.datasets) ? value.datasets : [];
  const publicAssets = Array.isArray(value.publicAssets) ? value.publicAssets : [];
  let slideCount = 0;
  if (value.presentation !== undefined) {
    if (!isPlainRecord(value.presentation) || !Array.isArray(value.presentation.slides)) return false;
    slideCount = value.presentation.slides.length;
  }
  const hasValidDatasetIds = datasets.every(
    (item) => isPlainRecord(item) && typeof item.id === 'string' && CONTENT_REF_ID_PATTERN.test(item.id),
  );
  const hasValidAssetIds = publicAssets.every(
    (item) => isPlainRecord(item) && typeof item.id === 'string' && CONTENT_REF_ID_PATTERN.test(item.id),
  );
  if (!hasValidDatasetIds || !hasValidAssetIds) return false;
  return slideCount > 0 || datasets.length > 0 || publicAssets.length > 0;
}

/** 校验 OpenAPI 3.x 版本且至少包含一条 `/` 开头的路径。 */
export function isValidOpenApiManifest(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (typeof value.openapi !== 'string' || !/^3\./.test(value.openapi)) return false;
  if (!isPlainRecord(value.paths)) return false;
  return Object.keys(value.paths).some((path) => path.startsWith('/'));
}

function normalizeEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  const singleQuote = String.fromCharCode(39);
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith(singleQuote) && trimmed.endsWith(singleQuote)))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function collectNonEmptyEnvValues(envContent: string): Map<string, string> {
  const values = new Map<string, string>();
  if (!envContent) return values;
  for (const line of envContent.split(/\r\n|\n|\r/)) {
    const match = line.match(/^[ \t]*([^\s=#][^=\r\n]*?)[ \t]*=[ \t]*([^\r\n]*)$/);
    if (!match) continue;
    const key = match[1]!.trim();
    const value = normalizeEnvValue(match[2]!);
    if (value) values.set(key, value);
  }
  return values;
}

/** 按约定变量优先级只提取接入所需的公开配置，不返回整个 .env。 */
export function readEnvValue(content: string, keys: readonly string[]): string {
  const values = collectNonEmptyEnvValues(content);
  for (const key of keys) {
    const value = values.get(key);
    if (value) return value;
  }
  return '';
}

/** 判断 .env 中是否配置了任意 Supabase URL 或 Key 别名；任一非空即视为 hybrid，避免半残配置误降级。 */
export function hasAnySupabaseEnv(content: string): boolean {
  const values = collectNonEmptyEnvValues(content);
  return [...URL_KEYS, ...ANON_KEYS].some((key) => values.has(key));
}

export function isPublicKey(value: string): boolean {
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    return JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString()).role === 'anon';
  } catch {
    return false;
  }
}

function isValidSupabaseConfig(url: string, key: string): boolean {
  return PUBLIC_SUPABASE_URL.test(url) && isPublicKey(key);
}

/** 校验全托管留存资料完整性；仅当资料自身完整、非错误页且可用时返回标准化参数。 */
export function parseAcceptedManagedSetup(
  material: ManagedAgentFriendlyMaterial | null | undefined,
): ManagedAcceptedSetup | undefined {
  if (!material || !material.guide?.trim() || looksLikeHtmlPage(material.guide)) return undefined;
  const appName = material.appName?.trim() || '';
  if (!appName) return undefined;
  const mode: AgentProjectMode = material.projectMode === 'static_only' ? 'static_only' : 'hybrid';
  if (mode === 'static_only') {
    if (!material.content?.trim()) return undefined;
    try {
      if (!isValidProjectContent(JSON.parse(material.content))) return undefined;
    } catch {
      return undefined;
    }
    return { projectMode: 'static_only', appName };
  }
  if (!material.manifest?.trim()) return undefined;
  try {
    if (!isValidOpenApiManifest(JSON.parse(material.manifest))) return undefined;
  } catch {
    return undefined;
  }
  const supabaseUrl = (material.supabaseUrl || '').trim().replace(/\/+$/, '');
  const anonKey = (material.anonKey || '').trim();
  if (!isValidSupabaseConfig(supabaseUrl, anonKey)) return undefined;
  return { projectMode: 'hybrid', appName, supabaseUrl, anonKey };
}

function normalizeUrlOrigin(url?: string | null): string {
  const trimmed = (url || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeHttpUrl(value?: string | null): string {
  const trimmed = value?.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

/** 解析正式线上环境地址：私有化未返回 publishUrl 时不猜测域名。 */
export function resolveProductionEnvironmentUrl(options: {
  endpoint: string;
  publicStatus?: number;
  publishUrl?: string | null;
  deploymentNode?: string | null;
  sessionKey?: string | null;
  sessionId?: string;
  targetRegion?: string | null;
}): string {
  if (options.publicStatus !== 1) return '';
  const resolvedPublishUrl = normalizeHttpUrl(options.publishUrl);
  if (resolvedPublishUrl) return resolvedPublishUrl;
  if (!options.deploymentNode || options.deploymentNode === 'PRIVATE') return '';
  const siteKey = options.sessionKey?.trim() || options.sessionId?.trim();
  return siteKey
    ? `https://${siteKey}.${getHostingDomainByRegion(options.endpoint, options.targetRegion)}`
    : '';
}

function validatePublishedOrigin(publishedUrl: string): string {
  try {
    const url = new URL(publishedUrl);
    const valid =
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !url.hostname.startsWith('id--');
    return valid ? url.origin : '';
  } catch {
    return '';
  }
}

function looksLikeHtmlPage(text: string): boolean {
  return /^\s*<(?:!doctype|html|head|body)\b/i.test(text);
}

export type PublicAssetFetcher = typeof fetch;

export class AgentFriendlyApi {
  constructor(
    private readonly client: ApiClient,
    private readonly fetcher: PublicAssetFetcher = fetch,
  ) {}

  /** 演示预览域名：始终跟随当前会话归属站点（主站 superun.yun / 国际站 superun.app）。 */
  previewOrigin(sessionId: string): string {
    return `https://id--${sessionId}.${getSuperunHostingDomain(this.client.config.endpoint)}`;
  }

  /** 无凭据读取公开站点产物，不走 BFF JSON 信封拆包，不把站点 401/403 错报成 PAT 失效。 */
  private async fetchPublicText(
    url: string,
    label: string,
    environment: AgentFriendlyEnvironment,
    sessionId: string,
  ): Promise<string> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 15_000);
    const signal = this.client.signal
      ? AbortSignal.any([timeout.signal, this.client.signal])
      : timeout.signal;
    try {
      let response: Response;
      try {
        response = await this.fetcher(url, {
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
          signal,
        });
      } catch {
        if (this.client.signal?.aborted)
          throw new CliError('INTERRUPTED', '已停止本地等待，远端任务不受影响');
        throw new CliError('PROTOCOL_ERROR', `读取${label}失败或超时（${url}），请稍后重试`, {
          sessionId,
          url,
          retryable: true,
        });
      }
      if (!response.ok) {
        const hint =
          environment === 'production'
            ? '线上发布版本暂不包含有效的 Agent 友好产物，请先更新 Agent 友好并重新上线运营，或使用 --env debug 获取演示版。'
            : '当前演示环境暂未生成有效的 Agent 友好产物，请先更新 Agent 友好后重试。';
        throw new CliError('PROTOCOL_ERROR', `无法读取${label}（HTTP ${response.status}）：${hint}`, {
          sessionId,
          url,
          httpStatus: response.status,
        });
      }
      let text: string;
      try {
        text = await response.text();
      } catch {
        if (this.client.signal?.aborted)
          throw new CliError('INTERRUPTED', '已停止本地等待，远端任务不受影响');
        throw new CliError('PROTOCOL_ERROR', `读取${label}正文失败或超时（${url}），请稍后重试`, {
          sessionId,
          url,
          retryable: true,
        });
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_PUBLIC_ASSET_BYTES) {
        throw new CliError('PROTOCOL_ERROR', `${label}体积超出校验上限，请先检查项目导出产物`, {
          sessionId,
          url,
        });
      }
      if (!text.trim() || looksLikeHtmlPage(text)) {
        const hint =
          environment === 'production'
            ? '请先更新 Agent 友好并重新上线运营，或使用 --env debug 获取演示版。'
            : '请先更新 Agent 友好后重试。';
        throw new CliError('PROTOCOL_ERROR', `${label}返回内容无效或为空，${hint}`, { sessionId, url });
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  async enabled(sessionId: string, options: { timeoutMs?: number } = {}): Promise<boolean> {
    const raw = (
      await this.client.request(
        `${PREFIX}/querySkillState`,
        { sessionId },
        options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs, retryRead: false } : {},
      )
    ).data;
    const result = parseWire(
      z.object({
        exists: z.boolean(),
        skills: z.record(z.object({ state: z.enum(['ENABLED', 'DISABLED']).optional() })).optional(),
      }),
      raw,
    );
    if (result.exists && !result.skills)
      throw new CliError('PROTOCOL_ERROR', '技能状态响应不完整，请重新查询');
    return [AGENT_FRIENDLY_SKILL_ID, LEGACY_AGENT_FRIENDLY_SKILL_ID].some(
      (id) => result.skills?.[id]?.state === 'ENABLED',
    );
  }

  /** 查询发布状态、线上域名与线上数据库地址。 */
  async publicationStatus(options: {
    sessionId: string;
    publicStatus?: number;
    sessionKey?: string | null;
    hasPublishedWebsite?: boolean;
    timeoutMs?: number;
  }): Promise<AgentPublicationCheck> {
    const effectivePublicStatus =
      options.publicStatus === 1 || options.hasPublishedWebsite ? 1 : options.publicStatus;
    if (effectivePublicStatus !== 1) {
      return {
        publicationStatus: 'unpublished',
        publishedOrigin: '',
        isUnpublished: true,
        hasUnpublishedVersion: false,
        useDemoEnvironment: true,
      };
    }
    try {
      const raw = (
        await this.client.request(
          `${PREFIX}/queryPublishLogInfo`,
          { sessionId: options.sessionId },
          options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs, retryRead: false } : {},
        )
      ).data;
      const info = parseWire(publishLogSchema, raw);
      const hasDeployedVersion = (info.publishedVersions ?? []).some((v) => v.deployStatus === 1);
      if (!hasDeployedVersion) {
        return {
          publicationStatus: 'unpublished',
          publishedOrigin: '',
          isUnpublished: true,
          hasUnpublishedVersion: false,
          useDemoEnvironment: true,
        };
      }
      const publishedUrl = resolveProductionEnvironmentUrl({
        endpoint: this.client.config.endpoint,
        publicStatus: effectivePublicStatus,
        publishUrl: info.publishUrl,
        deploymentNode: info.deploymentNode ?? info.targetRegion,
        sessionKey: options.sessionKey,
        sessionId: options.sessionId,
        targetRegion: info.targetRegion,
      });
      const publishedOrigin = validatePublishedOrigin(publishedUrl);
      if (!publishedOrigin) {
        return {
          publicationStatus: 'domainUnavailable',
          publishedOrigin: '',
          isUnpublished: false,
          hasUnpublishedVersion: false,
          useDemoEnvironment: false,
        };
      }
      const publishedSupabaseUrl = info.supabaseUrl?.trim().replace(/\/+$/, '') || undefined;
      const hasUnpublishedVersion = Boolean(info.unPublishedVersion);
      return {
        publicationStatus: 'published',
        publishedOrigin,
        ...(publishedSupabaseUrl ? { publishedSupabaseUrl } : {}),
        isUnpublished: false,
        hasUnpublishedVersion,
        useDemoEnvironment: hasUnpublishedVersion,
      };
    } catch (error) {
      if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
      return {
        publicationStatus: 'unavailable',
        publishedOrigin: '',
        isUnpublished: false,
        hasUnpublishedVersion: false,
        useDemoEnvironment: false,
      };
    }
  }

  /**
   * 演示（debug）环境 Supabase 连接解析：
   * - 仅明确确认的单库与 PRIVATE 共享分支允许复用基础库（并标记 isolated: false）；
   * - 托管隔离测试库分支强制校验有效 debugRuntimeUrl、.env.debug 同源且绝不等于基础库，否则返回 debugNotReady。
   */
  async resolveDebugSupabaseConnection(
    sessionId: string,
    baseEnvText: string,
  ): Promise<ResolvedDebugSupabaseConnection> {
    const baseSupabaseUrl = readEnvValue(baseEnvText, URL_KEYS).replace(/\/+$/, '');
    const baseAnonKey = readEnvValue(baseEnvText, ANON_KEYS);
    let deployment: z.infer<typeof isolatedDebugSchema>;
    try {
      deployment = parseWire(
        isolatedDebugSchema,
        await this.client.call(`${PREFIX}/queryIsolatedDebugDeployment`, { sessionId }),
      );
    } catch (error) {
      if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
      };
    }
    const generation = deployment.generation ?? undefined;
    const isConfirmedSingleDb =
      deployment.enabled === false &&
      (deployment.intent === 'DISABLED' || deployment.intent === 'PURGED') &&
      (!deployment.status || deployment.status === 'DELETED');
    if (isConfirmedSingleDb) {
      if (!isValidSupabaseConfig(baseSupabaseUrl, baseAnonKey)) {
        return {
          status: 'configInvalid',
          baseSupabaseUrl,
          baseAnonKey,
          debugSupabaseUrl: '',
          debugAnonKey: '',
          isolated: false,
          generation,
        };
      }
      return {
        status: 'ready',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: baseSupabaseUrl,
        debugAnonKey: baseAnonKey,
        isolated: false,
        generation,
      };
    }

    const isIsolatedReady =
      deployment.enabled === true &&
      deployment.intent === 'ENABLED' &&
      deployment.status === 'READY' &&
      deployment.canUse === true;
    if (!isIsolatedReady) {
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
        generation,
      };
    }

    const expectedDebugOrigin = normalizeUrlOrigin(deployment.debugRuntimeUrl);
    const baseOrigin = normalizeUrlOrigin(baseSupabaseUrl);

    if (deployment.clusterType === 'PRIVATE' && deployment.canOperateTestData !== true) {
      if (!isValidSupabaseConfig(baseSupabaseUrl, baseAnonKey)) {
        return {
          status: 'configInvalid',
          baseSupabaseUrl,
          baseAnonKey,
          debugSupabaseUrl: '',
          debugAnonKey: '',
          isolated: false,
          generation,
        };
      }
      if (expectedDebugOrigin && baseOrigin !== expectedDebugOrigin) {
        return {
          status: 'debugNotReady',
          baseSupabaseUrl,
          baseAnonKey,
          debugSupabaseUrl: '',
          debugAnonKey: '',
          isolated: true,
          generation,
        };
      }
      return {
        status: 'ready',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: baseSupabaseUrl,
        debugAnonKey: baseAnonKey,
        isolated: false,
        generation,
      };
    }

    // 非单库、非 PRIVATE 共享分支：必须有明确的隔离测试库目标地址，绝不放行未确认目标。
    if (!expectedDebugOrigin) {
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
        generation,
      };
    }

    let debugEnvText = '';
    try {
      const rawDebugEnv = await this.client.call(`${PREFIX}/queryAttachment`, {
        sessionId,
        name: '.env.debug',
      });
      debugEnvText = typeof rawDebugEnv === 'string' ? rawDebugEnv : '';
    } catch (error) {
      if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
        generation,
      };
    }

    const debugSupabaseUrl = readEnvValue(debugEnvText, URL_KEYS).replace(/\/+$/, '');
    const debugAnonKey = readEnvValue(debugEnvText, ANON_KEYS);
    if (!isValidSupabaseConfig(debugSupabaseUrl, debugAnonKey)) {
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
        generation,
      };
    }

    const debugOrigin = normalizeUrlOrigin(debugSupabaseUrl);
    if (debugOrigin !== expectedDebugOrigin || (baseOrigin && debugOrigin === baseOrigin)) {
      return {
        status: 'debugNotReady',
        baseSupabaseUrl,
        baseAnonKey,
        debugSupabaseUrl: '',
        debugAnonKey: '',
        isolated: true,
        generation,
      };
    }

    const hasValidBase = isValidSupabaseConfig(baseSupabaseUrl, baseAnonKey);
    return {
      status: 'ready',
      baseSupabaseUrl: hasValidBase ? baseSupabaseUrl : debugSupabaseUrl,
      baseAnonKey: hasValidBase ? baseAnonKey : debugAnonKey,
      debugSupabaseUrl,
      debugAnonKey,
      isolated: true,
      generation,
    };
  }

  /**
   * 按目标环境解析 static_only 或 hybrid 接入参数并校验目标产物可达：
   * - 传入 keptSetup 时，整套模式、项目名与正式版连接参数严格取自同一份全托管验收留存资料；
   * - 未传 keptSetup 时，按普通项目实时读取 `.env` 与目标产物。
   */
  async connection(options: {
    sessionId: string;
    appName: string;
    environment: AgentFriendlyEnvironment;
    publishedOrigin?: string;
    publishedSupabaseUrl?: string;
    keptSetup?: ManagedAcceptedSetup;
  }): Promise<AgentFriendlyConnection> {
    const { sessionId, environment, publishedOrigin = '', publishedSupabaseUrl, keptSetup } = options;
    const appName = (keptSetup ? keptSetup.appName : options.appName).trim();
    if (!/^[a-zA-Z0-9-]+$/.test(sessionId) || !appName)
      throw new CliError('PROTOCOL_ERROR', '项目缺少有效的会话标识或 sessionKey，无法生成接入指令');

    const targetOrigin =
      environment === 'production' ? publishedOrigin.replace(/\/+$/, '') : this.previewOrigin(sessionId);
    if (!targetOrigin)
      throw new CliError('PROTOCOL_ERROR', '尚未取得有效的正式线上访问域名，无法生成正式线上版接入指令', {
        sessionId,
      });

    const readCurrentEnv = async (): Promise<{ text: string; failed: boolean }> => {
      try {
        const content = await this.client.call(`${PREFIX}/queryAttachment`, { sessionId, name: '.env' });
        return { text: typeof content === 'string' ? content : '', failed: false };
      } catch (error) {
        if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
        return { text: '', failed: true };
      }
    };

    let projectMode: AgentProjectMode;
    let baseEnvText = '';
    if (keptSetup) {
      projectMode = keptSetup.projectMode;
      if (keptSetup.projectMode === 'hybrid') {
        const keptEnv = `VITE_SUPABASE_URL=${keptSetup.supabaseUrl}\nVITE_SUPABASE_PUBLISHABLE_KEY=${keptSetup.anonKey}`;
        if (environment === 'debug') {
          const current = await readCurrentEnv();
          baseEnvText = hasAnySupabaseEnv(current.text) ? current.text : keptEnv;
        } else {
          baseEnvText = keptEnv;
        }
      }
    } else {
      const current = await readCurrentEnv();
      if (current.failed) {
        throw new CliError('PROTOCOL_ERROR', '暂时无法读取项目环境配置（.env），请重试', { sessionId });
      }
      projectMode = hasAnySupabaseEnv(current.text) ? 'hybrid' : 'static_only';
      baseEnvText = current.text;
    }

    if (projectMode === 'static_only') {
      const contentUrl = `${targetOrigin}/superun/content.json`;
      const skillUrl = `${targetOrigin}/superun/SKILL.md`;
      const [rawContent] = await Promise.all([
        this.fetchPublicText(contentUrl, '项目静态内容（content.json）', environment, sessionId),
        this.fetchPublicText(skillUrl, '项目使用说明（SKILL.md）', environment, sessionId),
      ]);
      let parsedContent: unknown;
      try {
        parsedContent = JSON.parse(rawContent);
      } catch {
        throw new CliError(
          'PROTOCOL_ERROR',
          '项目静态内容（content.json）不是有效 JSON，请先更新 Agent 友好',
          {
            sessionId,
            url: contentUrl,
          },
        );
      }
      if (!isValidProjectContent(parsedContent)) {
        throw new CliError(
          'PROTOCOL_ERROR',
          '项目静态内容（content.json）缺少有效内容项或结构不符合规范，请先更新 Agent 友好',
          { sessionId, url: contentUrl },
        );
      }
      return {
        projectMode: 'static_only',
        environment,
        appName,
        sessionId,
        contentUrl,
        skillUrl,
      };
    }

    const manifestUrl = `${targetOrigin}/superun/openapi.json`;
    const rawManifest = await this.fetchPublicText(
      manifestUrl,
      '项目 OpenAPI 清单（openapi.json）',
      environment,
      sessionId,
    );
    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(rawManifest);
    } catch {
      throw new CliError(
        'PROTOCOL_ERROR',
        '项目 OpenAPI 清单（openapi.json）不是有效 JSON，请先更新项目接入能力',
        { sessionId, url: manifestUrl },
      );
    }
    if (!isValidOpenApiManifest(parsedManifest)) {
      throw new CliError(
        'PROTOCOL_ERROR',
        '项目 OpenAPI 清单版本无效或没有可用接口路径，请先更新项目接入能力',
        { sessionId, url: manifestUrl },
      );
    }

    if (environment === 'debug') {
      const resolved = await this.resolveDebugSupabaseConnection(sessionId, baseEnvText);
      if (resolved.status === 'debugNotReady') {
        throw new CliError(
          'INVALID_ARGUMENT',
          '测试环境尚未就绪，暂无法生成演示版接入指令；请稍后重试，或更新 Agent 友好并上线运营后使用正式线上版。',
          { sessionId, reason: 'debugNotReady' },
        );
      }
      if (resolved.status !== 'ready') {
        throw new CliError(
          'PROTOCOL_ERROR',
          '项目缺少有效的 Supabase 地址或公开访问 Key，无法交付可执行的接入指令',
          { sessionId },
        );
      }
      return {
        projectMode: 'hybrid',
        environment: 'debug',
        appName,
        sessionId,
        supabaseUrl: resolved.baseSupabaseUrl,
        anonKey: resolved.baseAnonKey,
        debugSupabaseUrl: resolved.debugSupabaseUrl,
        debugAnonKey: resolved.debugAnonKey,
        isolated: resolved.isolated,
        manifestUrl,
      };
    }

    const supabaseUrl = (
      keptSetup?.projectMode === 'hybrid' ? keptSetup.supabaseUrl : readEnvValue(baseEnvText, URL_KEYS)
    ).replace(/\/+$/, '');
    const anonKey =
      keptSetup?.projectMode === 'hybrid' ? keptSetup.anonKey : readEnvValue(baseEnvText, ANON_KEYS);
    // 指令会被复制到 Shell，仅接受 HTTPS 地址与公开 Key，不泄露误填的服务端凭据。
    if (!isValidSupabaseConfig(supabaseUrl, anonKey))
      throw new CliError(
        'PROTOCOL_ERROR',
        '项目缺少有效的 Supabase 地址或公开访问 Key，无法交付可执行的接入指令',
        { sessionId },
      );

    // 正式版交付前强核对线上发布日志记录的数据库地址，防止研发环境换库后错配线上清单。
    const expectedProdDbOrigin = normalizeUrlOrigin(publishedSupabaseUrl);
    const actualProdDbOrigin = normalizeUrlOrigin(supabaseUrl);
    if (expectedProdDbOrigin && actualProdDbOrigin !== expectedProdDbOrigin) {
      throw new CliError(
        'INVALID_ARGUMENT',
        '当前项目数据库配置与线上发布版本不一致，请先更新 Agent 友好并在运营中重新发布上线，或使用 --env debug 获取演示版。',
        { sessionId, reason: 'publishedSupabaseMismatch' },
      );
    }

    return {
      projectMode: 'hybrid',
      environment: 'production',
      appName,
      sessionId,
      supabaseUrl,
      anonKey,
      manifestUrl,
    };
  }
}
