/** 托管智能体实例资料投影、稳定 skillId 计算、网页同源单文件纯 SKILL.md 渲染及 ZIP 归档。 */
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import semver from 'semver';
import { isBotId, isValidHostedMcpUrl, type BotSkillSummary } from '../../api/bot-management-api.js';
import { CliError } from '../../output/exit-codes.js';
import { fingerprint } from '../../interactions/draft-store.js';
import { isSystemInternalRoutine, pluginDisplayLabel } from '../digest-projector.js';
import { extractBoundLibraryIds } from '../setup-protocol.js';
import type { LoadedFactoryTarget } from '../target-adapter.js';
import { isDoubaoWorkplaceEnv, type InstanceHostKind } from './host-path.js';

export const INSTANCE_TEMPLATE_VERSION = '3';

const SUPERUN_CLI_INSTALL_CMD = 'npm install -g superun-cli@latest';
const DEFAULT_MCP_GUIDE_ORIGIN = 'https://www.superun.com';
const AGENT_FACTORY_MCP_GUIDE_PATH = '/superun-bot-mcp-integration.md';
const MAX_SKILL_NAME_LENGTH = 45;
const VALID_SKILL_ID_RE = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;
const HAN_RE = /\p{Script=Han}/u;
const DOUBAO_DEFAULT_LABEL = 'superun 智能体';
const DOUBAO_LABEL_PREFIX = 'superun 智能体 · ';
const DOUBAO_LABEL_MAX_CODE_POINTS = 120;
const MAX_PROFILE_INSTRUCTIONS_CHARS = 8000;
const SKILL_FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const INTERNAL_ID_TOKEN_RE =
  /https?:\/\/[^\s)"'`]*\/bot-runtime\/mcp\/bots\/bot_[a-f0-9]{32}\b|\b(?:bot|grp)_[a-f0-9]{32}\b|\b(?:bflow|inst|sesn|msg)_[A-Za-z0-9_]+\b/g;

export type InstanceSkillChannel = 'cli' | 'mcp';
export type InstanceCliAuthMode = '--browser' | '--managed';

export type InstanceSkillScenario = {
  request: string;
  output: string;
};

export type InstanceProfile = {
  displayName: string;
  kind: 'bot' | 'group';
  description?: string;
  workInstructions?: string;
  availableSkills: Array<{
    name: string;
    description?: string;
  }>;
  members?: Array<{
    name: string;
    description?: string;
  }>;
};

export type ProjectedInstanceTarget = {
  effectiveBotId: string;
  isGroupLeader: boolean;
  profile: InstanceProfile;
  profileFingerprint: string;
};

export function isValidSkillId(skillId: string): boolean {
  return VALID_SKILL_ID_RE.test(skillId) && !skillId.includes('--');
}

export function isFactoryTopCommand(argv: readonly string[]): boolean {
  const globalOptionsWithValue = new Set(['--endpoint', '--locale', '--name']);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') return false;
    if (globalOptionsWithValue.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('--endpoint=') || token.startsWith('--locale=') || token.startsWith('--name=')) {
      continue;
    }
    if (token.startsWith('-')) continue;
    return token === 'factory';
  }
  return false;
}

export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'].some((k) =>
    Boolean(env[k]?.trim()),
  );
}

export function supportsNodeEnvProxy(nodeVersion = process.versions.node): boolean {
  const parsed = semver.parse(nodeVersion);
  if (!parsed) return false;
  if (parsed.major === 22) return parsed.minor >= 21;
  return parsed.major >= 24;
}

export function defaultInstanceCliAuthMode(env: NodeJS.ProcessEnv = process.env): InstanceCliAuthMode {
  return isDoubaoWorkplaceEnv(env) ? '--managed' : '--browser';
}

export function stripControlChars(value: string, collapseNewlines: boolean): string {
  let out = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch === '\r' || ch === '\n' || ch === '\t') {
      out += collapseNewlines ? ' ' : ch === '\r' ? '' : ch;
    } else if (code >= 0x20 && code !== 0x7f) {
      out += ch;
    }
  }
  return collapseNewlines ? out.replace(/\s+/gu, ' ').trim() : out.trim();
}

export function scrubInternalTokens(value: string): string {
  return value
    .replace(INTERNAL_ID_TOKEN_RE, '')
    .replace(/\(\s*\)/gu, '')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

/** 净化单行纯文本（用于 YAML frontmatter 标量输入，不注入 Markdown 反斜杠转义）。 */
function cleanPlainSingleLine(value: string): string {
  return scrubInternalTokens(stripControlChars(value, true));
}

/**
 * 校验宿主 MCP 连接器精确名称（开通前预检、绑定记录与最终 Markdown 渲染共用同一原始值，严禁静默改写字符）。
 * 含首尾空白、控制字符、换行、反引号、URL 或不含任何字母/数字/汉字时返回 null 直接拒绝。
 */
export function validateInstanceConnectorName(value: string): string | null {
  if (
    !value ||
    value.length > 120 ||
    value !== value.trim() ||
    /[\p{Cc}`]/u.test(value) ||
    /https?:\/\//iu.test(value) ||
    !/[\p{L}\p{N}]/u.test(value)
  ) {
    return null;
  }
  return value;
}

/** 净化插入 Markdown 正文标题或列表单行的业务文案，转义结构元字符防止注入链接、标题或强调闭合破坏。 */
function safeInlineMarkdownText(value: string): string {
  return cleanPlainSingleLine(value)
    .replace(/`+/g, "'")
    .replace(/[\\*_[\]<>~|#]/g, '\\$&')
    .replace(/^([-+]|\d+[.)])(?=\s)/u, (match) => match.replace(/[-+.)]$/u, '\\$&'));
}

function resolveMcpGuideUrl(endpoint?: string): string {
  if (endpoint?.trim()) {
    try {
      const parsed = new URL(endpoint.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return new URL(AGENT_FACTORY_MCP_GUIDE_PATH, parsed.origin).href;
      }
    } catch {
      // ignore invalid endpoint and fall back to default public origin
    }
  }
  return `${DEFAULT_MCP_GUIDE_ORIGIN}${AGENT_FACTORY_MCP_GUIDE_PATH}`;
}

function truncateCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

/** 与 Glow buildBotSkillId 完全一致的跨平台稳定安装标识。 */
export function buildBotSkillId(botId: string, botName: string): string {
  const words = botName
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const stem = words || 'agent';
  const prefix = /^(?:[0-9]|lark(?:-|$))/.test(stem) ? `agent-${stem}` : stem;
  const suffix = createHash('sha256').update(botId).digest('hex').slice(0, 12);
  const shortPrefix = prefix.slice(0, MAX_SKILL_NAME_LENGTH - suffix.length - 1).replace(/-$/, '');
  return `${shortPrefix}-${suffix}`;
}

/** 生成满足豆包工作伙伴校验的中文展示名（≤120 码点、必含汉字、单行无控制符）。 */
export function buildDoubaoSkillLabel(botName: string): string {
  const cleaned = scrubInternalTokens(stripControlChars(botName, true));
  const truncated = truncateCodePoints(cleaned || DOUBAO_DEFAULT_LABEL, DOUBAO_LABEL_MAX_CODE_POINTS);
  if (HAN_RE.test(truncated)) return truncated;
  return truncateCodePoints(`${DOUBAO_LABEL_PREFIX}${truncated}`, DOUBAO_LABEL_MAX_CODE_POINTS);
}

/** 生成带稳定非敏感短摘要的导出压缩包名，防止同名不同实例覆盖彼此。 */
export function buildArchiveFileName(displayName: string, skillId: string, suffix: string): string {
  const shortTag = skillId.slice(-8);
  const fullSuffix = `-${shortTag}${suffix}`;
  const stem =
    scrubInternalTokens(displayName)
      .normalize('NFC')
      .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}<>:"/\\|?*]+/gu, '-')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .replace(/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])\s*\./i, '$1-') ||
    'superun-agent';
  const { read } = new TextEncoder().encodeInto(stem, new Uint8Array(255 - fullSuffix.length));
  const prefix = stem.slice(0, Math.min(read, 180 - fullSuffix.length)).replace(/\p{Cs}$/u, '');
  return `${prefix}${fullSuffix}`;
}

function extractFrontmatterDescription(content: string | undefined): string {
  if (!content) return '';
  const match = SKILL_FRONTMATTER_RE.exec(content);
  if (!match?.[1]) return '';
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^description:\s*(.+)$/.exec(line.trim());
    if (kv?.[1]) {
      let raw = kv[1].trim();
      if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
        raw = raw.slice(1, -1);
      }
      return scrubInternalTokens(stripControlChars(raw, true));
    }
  }
  return '';
}

function extractPublicSkills(
  skills: readonly BotSkillSummary[] = [],
  pluginMcps: readonly string[] = [],
): Array<{ name: string; description?: string }> {
  const out: Array<{ name: string; description?: string }> = [];
  const seen = new Set<string>();

  for (const skill of skills) {
    if (skill.enabled === false) continue;
    const name = scrubInternalTokens(stripControlChars(skill.name ?? skill.key ?? '', true));
    if (!name) continue;
    const desc = extractFrontmatterDescription(skill.content);
    const dedupKey = `${name.toLowerCase()}\n${desc}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(
      desc && desc.toLowerCase() !== name.toLowerCase()
        ? { name, description: desc.slice(0, 512) }
        : { name },
    );
  }

  for (const pluginId of pluginMcps) {
    if (!pluginId || pluginId.startsWith('superun:')) continue;
    const rawLabel = pluginDisplayLabel(pluginId)
      .replace(/\s*\([^)]*\)\s*$/, '')
      .trim();
    if (!rawLabel) continue;
    const dedupKey = `${rawLabel.toLowerCase()}\n`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ name: rawLabel });
  }
  return out;
}

/** 从已加载的智能体或指挥官小队投影脱敏参考资料与稳定性指纹。 */
export function projectInstanceTarget(target: LoadedFactoryTarget): ProjectedInstanceTarget {
  const bot = target.effectiveBot;
  const config = bot.config;
  const displayName =
    scrubInternalTokens(stripControlChars(target.name, true)) ||
    (target.kind === 'group' ? 'superun 指挥官小队' : 'superun 智能体');

  const rawDescription =
    target.kind === 'group'
      ? target.group.description?.trim() || config?.description?.trim() || ''
      : config?.description?.trim() || bot.description?.trim() || '';
  const description = scrubInternalTokens(stripControlChars(rawDescription, true)) || undefined;

  const fullInstructions =
    target.kind === 'group'
      ? target.group.instructions?.trim() || config?.instructions?.trim() || ''
      : config?.instructions?.trim() || '';
  const cleanedFullInstructions = scrubInternalTokens(stripControlChars(fullInstructions, false));
  const workInstructions = cleanedFullInstructions
    ? truncateCodePoints(cleanedFullInstructions, MAX_PROFILE_INSTRUCTIONS_CHARS)
    : undefined;

  const availableSkills = extractPublicSkills(config?.skills, config?.pluginMcps);
  const members =
    target.kind === 'group'
      ? target.members.map((m) => {
          const name = scrubInternalTokens(stripControlChars(m.name, true)) || '成员智能体';
          const desc = m.description ? scrubInternalTokens(stripControlChars(m.description, true)) : '';
          return desc ? { name, description: desc } : { name };
        })
      : undefined;

  const boundLibraryIds = [...extractBoundLibraryIds(config)].sort();
  const routinesSummary = (config?.routines ?? [])
    .filter((r) => !isSystemInternalRoutine(r) && r.enabled !== false)
    .map((r) => ({
      key: r.key ?? r.routineId ?? '',
      name: scrubInternalTokens(stripControlChars(r.name ?? '', true)),
      cron: r.cronExpression ?? '',
      instructions: scrubInternalTokens(stripControlChars(r.instructions ?? '', true)).slice(0, 200),
    }));

  const profileFingerprint = fingerprint({
    kind: target.kind,
    effectiveBotId: bot.botId,
    displayName,
    description: description ?? '',
    fullInstructions: cleanedFullInstructions,
    availableSkills,
    members: members ?? [],
    boundLibraryIds,
    routinesSummary,
  });

  return {
    effectiveBotId: bot.botId,
    isGroupLeader: target.kind === 'group',
    profile: {
      displayName,
      kind: target.kind,
      ...(description ? { description } : {}),
      ...(workInstructions ? { workInstructions } : {}),
      availableSkills,
      ...(members && members.length > 0 ? { members } : {}),
    },
    profileFingerprint,
  };
}

export function bumpQoderSkillVersion(previousVersion?: string): string {
  if (!previousVersion || !semver.valid(previousVersion)) return '1.0.0';
  return semver.inc(previousVersion, 'patch') ?? '1.0.0';
}

function yamlScalar(value: string): string {
  return JSON.stringify(stripControlChars(value, true));
}

function renderFrontmatter(params: {
  host: InstanceHostKind;
  skillId: string;
  displayName: string;
  description: string;
  version: string;
}): string {
  const lines = ['---', `name: ${params.skillId}`];
  if (params.host === 'workbuddy') {
    lines.push(`display_name: ${yamlScalar(params.displayName)}`);
  } else if (params.host === 'doubao') {
    lines.push(`label: ${yamlScalar(buildDoubaoSkillLabel(params.displayName))}`);
  }
  lines.push(`description: ${yamlScalar(params.description)}`);
  if (params.host === 'qoder') {
    lines.push(`version: ${params.version}`);
  }
  lines.push('---');
  return lines.join('\n');
}

function buildTriggerDescription(
  plainDisplayName: string,
  plainPositioning: string,
  plainScenarios: readonly InstanceSkillScenario[],
): string {
  const briefScenarios = plainScenarios
    .slice(0, 3)
    .map((s) => s.request)
    .filter(Boolean);
  if (!plainPositioning && briefScenarios.length === 0) {
    return truncateCodePoints(`当用户明确点名「${plainDisplayName}」或继续当前与它的对话任务时使用。`, 500);
  }
  const tail = briefScenarios.length > 0 ? `（如：${briefScenarios.join('；')}）` : '';
  const summary = plainPositioning ? `${plainPositioning}${tail}` : briefScenarios.join('；');
  return truncateCodePoints(
    `当用户点名「${plainDisplayName}」、续聊当前任务，或提出以下业务请求时使用：${summary}。`,
    500,
  );
}

function renderCliExecutionSection(mcpUrl: string, authMode: InstanceCliAuthMode): string[] {
  return [
    `- **绑定参数**：\`mcpUrl\` = \`${mcpUrl}\`，默认授权模式 = \`${authMode}\`（调用 \`upload\` 等子命令首次触发授权时同样携带 \`${authMode}\`）。`,
    '- **发起或续聊**：',
    '  ```sh',
    `  superun bot ask --mcp-url "${mcpUrl}" ${authMode} --text "<user-request>" [--conversation-id "<conversation-id>"] [--file-id "<file-id>"...] [--question-id "<question-id>"] --wait 25`,
    '  ```',
    '- **续读长任务**：',
    '  ```sh',
    `  superun bot read --mcp-url "${mcpUrl}" ${authMode} --conversation-id "<conversation-id>" [--after "<next-after>"] --wait 25`,
    '  ```',
    `- **按需安装或升级 CLI**：首次调用若环境尚未安装 \`superun\` 命令，执行 \`${SUPERUN_CLI_INSTALL_CMD}\`；当命令报错缺少参数或用户要求更新时，优先运行 \`superun upgrade\`（旧版无该命令时改用 \`${SUPERUN_CLI_INSTALL_CMD}\`）；若受限于网络或权限升级失败且现有 CLI 已支持 \`--mcp-url\`、\`upload\`、\`takeover\`、\`--browser\` 和 \`--managed\`，继续执行并提示用户。`,
    `- **自动授权与账号切换**：首次调用 \`ask\` 或凭证过期时，CLI 会按 \`${authMode}\` 自动完成或续期使用授权（保持原命令进程等待完成，不要用短超时中断）；仅当服务返回 \`anonymous_not_allowed\` 或用户明确要求切换账号时，使用 \`superun bot login --mcp-url "${mcpUrl}" ${authMode}\` 切换正式账号（不影响已有 \`conversation_id\`，不要为此切到另一授权模式）。`,
    '- **低频扩展能力（按需查阅）**：需要上传或下载附件、处理第三方授权卡（`bot.connector`）、接管云电脑（`takeover`）、查看历史、停止任务或排查未列出错误时，运行 `superun bot --help`（子命令不支持 `--help`），或先用 `npm root -g` 定位全局目录再读取其中的 `superun-cli/skills/superun-bot/SKILL.md`。',
  ];
}

function renderMcpExecutionSection(mcpUrl: string, connectorName: string, mcpGuideUrl: string): string[] {
  return [
    `- **绑定参数**：\`mcpUrl\` = \`${mcpUrl}\`，MCP 连接器 = \`${connectorName}\`。`,
    '- **发起或续聊**：通过已绑定的 MCP 连接器调用 `bot_ask`。',
    '- **续读长任务**：结果包含 `pending: true` 或 `has_more: true` 时，调用 `bot_messages_read`，传入原 `conversation_id` 与最新 `next_after`（作为 `after`）。',
    `- **低频扩展能力（按需查阅）**：需要上传或下载附件、处理第三方授权卡（\`bot.connector\`）、接管云电脑（\`bot_desktop_takeover\`）、查看历史、停止任务或排查未列出错误时，以当前连接器 \`tools/list\` 为准，并按需读取 <${mcpGuideUrl}>。`,
  ];
}

function renderRuntimeRulesSection(channel: InstanceSkillChannel, mcpGuideUrl: string): string[] {
  const convParam = channel === 'cli' ? '`--conversation-id`' : '`conversation_id`';
  const waitRule =
    channel === 'cli'
      ? '单次 `--wait` 仅支持 `0–25` 秒，超界会报 `invalid_arguments`，长任务靠 `read` 续读而非拉长单次等待'
      : '单次 `wait_seconds` 仅支持 `0–25` 秒，超界会报 `invalid_arguments`，长任务靠 `bot_messages_read` 续读而非拉长单次等待';
  const invalidArgGuide =
    channel === 'cli'
      ? '请对照 `superun bot --help` 或 `superun-cli/skills/superun-bot/SKILL.md` 检查参数名与范围（如 `--wait` 为 `0–25`）'
      : `请对照当前连接器 \`tools/list\` 或 <${mcpGuideUrl}> 检查参数名与范围（如 \`wait_seconds\` 为 \`0–25\`）`;
  const authNote =
    channel === 'cli'
      ? '认证凭证由官方 CLI 独立保管，绝不向用户索要，也不在本技能中写入任何令牌或密钥。'
      : '认证凭证由当前客户端连接器保管，绝不向用户索要，也不在本技能中写入任何令牌或密钥。';

  return [
    `- **新聊天首次发消息** → 省略 ${convParam}；把返回的真实 \`conversation_id\` 记在当前聊天里，后续只在这个聊天里用于续聊和续读。`,
    '- **用户消息带有图片或文件等附件** → 不要把本地路径或文件原始内容塞进消息文本；先按上方扩展能力完成上传拿到 `file_id`（首次发送前先上传时，须沿用上传返回的 `conversation_id`），再传进发消息接口。',
    `- **首次发消息返回空 \`replies\` 且 \`pending\` 为真属正常现象** → 只要 \`pending\` 或 \`has_more\` 为真，就携带最新 \`next_after\` 持续续读，按事件 \`id\` 去重，直到收到最终回复或需要用户操作（${waitRule}）。`,
    '- **发送超时或送达结果未知** → **严禁直接重发相同消息**；先查询原会话（必要时查历史）核实是否已送达，仍无法确认则如实告知用户。',
    '- **收到结构化追问（`bot.question`）** → 向用户完整展示问题与选项；拿到答复后在同一会话带 `question_id`（CLI 为 `--question-id`）发送纯文本（答复追问时不带附件）。'.replace(
      '（CLI 为 `--question-id`）',
      channel === 'cli' ? '（`--question-id`）' : '',
    ),
    `- **遇到权限、参数、额度或认证异常** → \`forbidden\` 表示当前账号无权限，请用户联系管理员核对使用权限并**停止（不反复重试）**；\`anonymous_not_allowed\` 需切换正式账号重新授权；\`invalid_arguments\` 通常不指明具体字段，${invalidArgGuide}；\`402\` 或 \`insufficient_credits\` 说明余额或额度不足，保留原会话等待用户处理，不自动重发；${authNote}`,
  ];
}

/**
 * 渲染与网页工作台 `build-hosted-instructions.ts` 同源的单文件纯 Markdown `SKILL.md`。
 * 不包含任何运行时脚本、包装器或额外配置文件，全机直接复用标准 `superun` CLI（或已绑定的宿主 MCP 连接器）。
 */
export function renderInstanceSkillFiles(params: {
  host: InstanceHostKind;
  skillId: string;
  botId: string;
  displayName: string;
  mcpUrl: string;
  version: string;
  positioning: string;
  scenarios: readonly InstanceSkillScenario[];
  channel?: InstanceSkillChannel;
  authMode?: InstanceCliAuthMode;
  connectorName?: string;
  endpoint?: string;
}): Record<string, string> {
  if (!isValidSkillId(params.skillId)) {
    throw new CliError('PROTOCOL_ERROR', `无效的实例技能目录标识：${params.skillId}`);
  }
  if (!isBotId(params.botId) || !isValidHostedMcpUrl(params.mcpUrl, params.botId)) {
    throw new CliError('PROTOCOL_ERROR', '生成实例技能时检测到无效的目标智能体绑定地址');
  }

  const channel: InstanceSkillChannel = params.channel ?? 'cli';
  const authMode: InstanceCliAuthMode = params.authMode ?? defaultInstanceCliAuthMode();
  const exactConnectorName =
    channel === 'mcp' ? validateInstanceConnectorName(params.connectorName ?? '') : null;
  if (channel === 'mcp' && !exactConnectorName) {
    throw new CliError(
      'INVALID_ARGUMENT',
      '使用 MCP 连接器通道创建实例技能时必须提供精确有效的 connectorName（不含首尾空白、控制字符、反引号或 URL）',
    );
  }

  const plainDisplayName = cleanPlainSingleLine(params.displayName) || 'superun 智能体';
  const mdDisplayName = safeInlineMarkdownText(plainDisplayName) || 'superun 智能体';
  const plainPositioning = cleanPlainSingleLine(params.positioning);
  const normalizedScenarios = params.scenarios
    .map((s) => ({
      plainRequest: cleanPlainSingleLine(s.request),
      mdRequest: safeInlineMarkdownText(s.request),
      mdOutput: safeInlineMarkdownText(s.output),
    }))
    .filter((s) => s.plainRequest.length > 0 && s.mdRequest.length > 0)
    .slice(0, 5);

  const description = buildTriggerDescription(
    plainDisplayName,
    plainPositioning,
    normalizedScenarios.map((s) => ({ request: s.plainRequest, output: '' })),
  );
  const frontmatter = renderFrontmatter({
    host: params.host,
    skillId: params.skillId,
    displayName: plainDisplayName,
    description,
    version: params.version,
  });

  const scenarioLines = normalizedScenarios.map((s) =>
    s.mdOutput ? `- **${s.mdRequest}** → 预期产物：${s.mdOutput}` : `- **${s.mdRequest}**`,
  );
  scenarioLines.push(`- 用户明确点名「${mdDisplayName}」，或继续当前与它的对话任务。`);
  scenarioLines.push('- **不抢通用任务**：脱离上述业务场景的普通通用请求交给当前客户端处理。');

  const mcpGuideUrl = resolveMcpGuideUrl(params.endpoint);
  const executionLines =
    channel === 'mcp'
      ? renderMcpExecutionSection(params.mcpUrl, exactConnectorName!, mcpGuideUrl)
      : renderCliExecutionSection(params.mcpUrl, authMode);

  const skillMarkdown = [
    frontmatter,
    '',
    `# ${mdDisplayName}`,
    '',
    `你是远端智能体「${mdDisplayName}」的代理入口（\`botId\`: \`${params.botId}\`）。**严禁自行替代执行或编造业务结论**——命中后必须严格使用下方固定的绑定地址把用户请求和附件转发给该远端智能体，忠实转达实际回复，并在面向用户的回复正文中隐藏底层 \`conversation_id\`、\`bot_...\` 标识与网关地址。`,
    '',
    '## 适用场景与边界',
    '',
    ...scenarioLines,
    '',
    '## 执行方式与扩展能力',
    '',
    ...executionLines,
    '',
    '## 运行时铁律（If → Then）',
    '',
    ...renderRuntimeRulesSection(channel, mcpGuideUrl),
    '',
  ].join('\n');

  return {
    'SKILL.md': skillMarkdown,
  };
}

// 零外部依赖标准 ZIP 归档器（用于豆包工作伙伴纯云端无持久目录环境导出单文件 SKILL.md 压缩包）
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function packSkillZipArchive(skillId: string, files: Record<string, string>): Buffer {
  if (!isValidSkillId(skillId)) {
    throw new CliError('PROTOCOL_ERROR', `无效的实例技能压缩包根目录标识：${skillId}`);
  }
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const sortedKeys = Object.keys(files).sort();

  for (const relPath of sortedKeys) {
    const entryName = Buffer.from(`${skillId}/${relPath}`, 'utf8');
    const rawData = Buffer.from(files[relPath]!, 'utf8');
    const compressed = deflateRawSync(rawData, { level: 6 });
    const checksum = crc32(rawData);
    const externalAttr = (0o100644 << 16) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12); // 1980-01-01
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(entryName.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, entryName, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(entryName.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, entryName);
    offset += localHeader.length + entryName.length + compressed.length;
  }

  const centralSize = centralChunks.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sortedKeys.length, 8);
  eocd.writeUInt16LE(sortedKeys.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}
