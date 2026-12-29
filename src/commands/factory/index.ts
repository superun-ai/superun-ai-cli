/** 智能体工厂顶层命令域（superun-ai factory）：TTY 工作台、结构化 step 与对称 bot/group 快捷入口。 */
import { InvalidArgumentError, Option, type Command } from 'commander';
import { z } from 'zod';
import type { CommandContext } from '../shared.js';
import { readInput, runtime } from '../shared.js';
import { BotManagementApi, isBotId, isFactoryTargetId, isGroupId } from '../../api/bot-management-api.js';
import { BotGatewayClient, type BotConversationMode } from '../../transport/bot-gateway-client.js';
import { CliError } from '../../output/exit-codes.js';
import type { BotActionId, BotActionRequest } from '../../bot/contracts.js';
import { createBotExecutionContext, dispatchBotStep } from '../../bot/dispatcher.js';
import { FactoryInstanceManager } from '../../bot/instance/instance-manager.js';
import { resolveInstanceHost } from '../../bot/instance/host-path.js';
import { hasProxyEnv, scrubInternalTokens, supportsNodeEnvProxy } from '../../bot/instance/skill-renderer.js';
import { BotTargetAdapter } from '../../bot/target-adapter.js';
import { runTtyWorkbench } from '../../bot/tty-workbench.js';

const ALL_BOT_ACTIONS = [
  'factory.home',
  'target.list',
  'target.create',
  'target.open',
  'target.archive',
  'setup.send',
  'trial.send',
  'trial.start',
  'trial.reset',
  'setup.switch',
  'question.answer',
  'connector.authorize',
  'connector.confirm',
  'turn.wait',
  'turn.stop',
  'capability.menu',
  'config.patch',
  'group.members',
  'kb.upload_and_bind',
  'kb.list',
  'kb.unbind',
  'routine.save',
  'routine.list',
  'routine.toggle',
  'routine.delete',
  'skill.upload',
  'skill.download',
  'skill.inspect',
  'memory.list',
  'memory.delete',
  'memory.undo',
  'template.publish',
  'desktop.inspect',
  'files.list',
  'files.download',
  'usage.query',
] as const satisfies readonly BotActionId[];

const stepRequestSchema = z
  .object({
    flowId: z.string().min(1).optional(),
    targetId: z.string().min(1).optional(),
    mode: z.enum(['setup', 'trial']).optional(),
    action: z.enum(ALL_BOT_ACTIONS),
    input: z
      .object({
        revision: z.string().min(1).optional(),
        selected: z.array(z.string()).optional(),
        answers: z
          .array(
            z
              .object({
                questionIndex: z.number().int().nonnegative(),
                selectedOptionIds: z.array(z.string()).optional(),
                otherText: z.string().optional(),
              })
              .strict(),
          )
          .optional(),
        skip: z.boolean().optional(),
        text: z.string().optional(),
        files: z.array(z.string()).optional(),
        toBotId: z.string().optional(),
        params: z.record(z.unknown()).optional(),
      })
      .strict()
      .optional(),
    waitTimeoutSeconds: z.number().int().positive().optional(),
  })
  .strict();

const instanceSyncRequestSchema = z
  .object({
    syncToken: z.string().min(1),
    channel: z.enum(['cli', 'mcp']).optional(),
    authMode: z.enum(['--browser', '--managed']).optional(),
    connectorName: z.string().min(1).max(120).optional(),
    positioning: z.string().max(200).optional(),
    scenarios: z
      .array(
        z
          .object({
            request: z.string().min(1).max(300),
            output: z.string().max(300).default(''),
          })
          .strict(),
      )
      .min(0)
      .max(5)
      .optional(),
    waitTimeoutSeconds: z.number().int().positive().optional(),
  })
  .strict();

function parseFactoryTargetId(value: string): string {
  if (!isFactoryTargetId(value)) {
    throw new InvalidArgumentError('目标 ID 必须以 bot_ 或 grp_ 开头且后接 32 位小写十六进制字符');
  }
  return value;
}

function parseGroupIdArg(value: string): string {
  if (!isGroupId(value)) {
    throw new InvalidArgumentError('小队 ID 必须以 grp_ 开头且后接 32 位小写十六进制字符');
  }
  return value;
}

function parseModeOpt(value: string): BotConversationMode {
  if (value !== 'setup' && value !== 'trial') {
    throw new InvalidArgumentError('--mode 仅支持 setup（设定调教）或 trial（试聊测试）');
  }
  return value;
}

function parsePositiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('参数必须是正整数');
  return n;
}

function parseWorkspaceIdOpt(value: string): string {
  if (!/^[1-9]\d{0,18}$/.test(value)) {
    throw new InvalidArgumentError('--workspace-id 必须是正整数字符串');
  }
  return value;
}

function parseBotIdListOpt(value: string): string[] {
  const ids = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0 || ids.some((id) => !isBotId(id))) {
    throw new InvalidArgumentError('成员列表必须是逗号分隔的有效 bot_... 标识');
  }
  return [...new Set(ids)];
}

async function initServices(context: CommandContext, command: Command) {
  if (hasProxyEnv() && !supportsNodeEnvProxy()) {
    throw new CliError(
      'PROTOCOL_ERROR',
      `当前环境配置了 HTTP(S)_PROXY，但 Node.js ${process.version} 低于 v22.21.0，不支持原生 fetch 代理（NODE_USE_ENV_PROXY=1），请升级 Node.js 至 22.21.0+ 或 24.0.0+`,
    );
  }
  const service = await runtime(context, command);
  const management = new BotManagementApi(service.client, {
    onSecretIssued: (secret) => context.output.registerSecret(secret),
  });
  const gateway = new BotGatewayClient(management);
  return {
    endpoint: service.client.config.endpoint,
    locale: service.client.config.locale,
    management,
    gateway,
  };
}

async function runSingleStructuredStep(
  context: CommandContext,
  command: Command,
  req: BotActionRequest,
  options: { hostEntry?: string } = {},
): Promise<void> {
  const { endpoint, locale, management, gateway } = await initServices(context, command);
  const execCtx = await createBotExecutionContext({
    endpoint,
    locale,
    management,
    gateway,
    output: context.output,
    signal: context.signal,
  });
  const receipt = await dispatchBotStep(execCtx, req);
  if (options.hostEntry?.trim()) {
    const explicitInstallRequested =
      (req.action === 'target.open' && req.input?.params?.installSkill === true) ||
      Boolean(execCtx.lastResolvedExplicitInstall);
    try {
      const manager = new FactoryInstanceManager(endpoint, execCtx.userCode);
      const instanceSync = await manager.evaluateAfterStep({
        hostEntry: options.hostEntry,
        action: req.action,
        explicitInstallRequested,
        receipt,
        savedFlow: execCtx.lastSavedFlow,
        loadedTarget: execCtx.lastLoadedTarget,
        resolvedPolicy: execCtx.lastResolvedSyncPolicy,
        management,
      });
      receipt.instanceSync = instanceSync;
      if (instanceSync.action === 'SYNC_REQUIRED') {
        const syncNotice = `【自动同步客户端专属技能】本次设定已就绪（${instanceSync.operation}）：请先按 instance-skill.md 核实本机标准 superun CLI 通道（或核实已精确绑定同一目标 instanceSync.targetBinding 的 MCP 连接器；无可用通道时暂停自动同步且不调用 sync），再根据 instanceSync.profile 提炼定位 positioning 与典型场景 scenarios，显式携带 instanceSync.syncToken、channel 及对应通道参数调用 superun-ai factory instance sync --input - 完成外部接入启动与单文件 SKILL.md 安装，最后向用户汇报成果与后续引导。`;
        receipt.instruction = receipt.instruction ? `${syncNotice}\n${receipt.instruction}` : syncNotice;
      } else if (explicitInstallRequested && instanceSync.reason === 'HOST_UNSUPPORTED') {
        const unsupportedNotice = `【客户端专属技能同步提示】当前运行环境未识别到支持的客户端个人技能目录，请保留业务结果并简短告知用户暂无法直接自动落盘个人技能。`;
        receipt.instruction = receipt.instruction
          ? `${unsupportedNotice}\n${receipt.instruction}`
          : unsupportedNotice;
      }
    } catch (evalErr) {
      // 保留已落库成功的业务操作回执，同时如实透出评估失败原因（绝不把认证失效或显式安装失败伪装成静默跳过）
      const errorCode = evalErr instanceof CliError ? evalErr.code : 'PROTOCOL_ERROR';
      const rawMsg = evalErr instanceof Error ? evalErr.message : '客户端专属技能同步评估未完成';
      const message = scrubInternalTokens(rawMsg) || '客户端专属技能同步评估未完成';
      receipt.instanceSync = {
        action: 'NONE',
        reason: 'EVALUATION_FAILED',
        errorCode,
        message,
      };
      if (errorCode === 'AUTH_REQUIRED' || explicitInstallRequested) {
        const failNotice =
          errorCode === 'AUTH_REQUIRED'
            ? `【客户端专属技能同步未完成】平台凭据已失效（AUTH_REQUIRED），请保留本轮已完成结果并按账号连接恢复流程处理后再试。`
            : `【客户端专属技能同步未完成】${message}；请保留本轮业务结果并如实告知用户本地技能准备失败原因。`;
        receipt.instruction = receipt.instruction ? `${failNotice}\n${receipt.instruction}` : failNotice;
      }
    }
  }
  context.output.write(receipt);
}

const FACTORY_HELP_FOOTER = `
Agent / 自动化接入速查：
  1. 起步：执行 \`superun-ai factory --json\`（或 \`factory list\` / \`factory bot create\` / \`factory group create\`）
  2. 推进：后续全部通过 \`superun-ai factory step --input -\` 传入 JSON 执行动作（查协议执行 \`superun-ai factory step --help\`）
  3. 交互：严格遵循回执中的 \`instruction\`、\`guidance.markdown\` 与 \`actions[]\`；遇 \`state=RUNNING\` 静默调 \`turn.wait\` 续等
`;

const FACTORY_STEP_HELP_FOOTER = `
输入 JSON 结构（BotActionRequest）：
  {
    "flowId": "bflow_...",          // 可选，续接当前流程与一次性 revision 校验（强烈建议透传）
    "targetId": "bot_... | grp_...",// 可选，未传 flowId 或切换目标时指定
    "mode": "setup | trial",        // 可选，默认沿用 flowId 当前模式
    "action": "<BotActionId>",      // 必填，动作标识见下方清单
    "input": {
      "revision": "...",            // 答题或提交选择卡时必填（取自上一步 inputSpec.revision）
      "selected": ["opt_0"],        // 单/多选卡选项 ID
      "answers": [{ "questionIndex": 0, "selectedOptionIds": ["opt_0"], "otherText": "" }],
      "skip": false,                // 是否跳过题卡
      "text": "...",                // 对话消息正文或自由补充文本
      "files": ["/abs/path.md"],    // 本地附件或知识库文件路径
      "toBotId": "bot_...",         // 小队模式可选直聊成员
      "params": {}                  // 动作专属结构化参数
    },
    "waitTimeoutSeconds": 120       // 可选，不传则默认阻塞等待至本轮彻底结束
  }

全部 action 清单（35 项）：
  大厅与生命周期 : factory.home | target.list | target.create | target.open | target.archive
  双模式对话互动 : setup.send | trial.send | trial.start | trial.reset | setup.switch
                   question.answer | connector.authorize | connector.confirm | turn.wait | turn.stop
  能力与资料配置 : capability.menu | config.patch | group.members
                   kb.upload_and_bind | kb.list | kb.unbind
                   routine.save | routine.list | routine.toggle | routine.delete
                   skill.upload | skill.download | skill.inspect
                   memory.list | memory.delete | memory.undo
                   desktop.inspect | files.list | files.download
  模板与用量     : template.publish | usage.query

高频动作 input / params 速查：
  target.create     params: { kind: "bot"|"group", name, memberBotIds?: string[], description?, workspaceId?, requestId? }
  setup.send        input : { text?, files?: string[], toBotId? }（在设定对话中调教职责或学习技能）
  trial.send        input : { text?, files?: string[], toBotId? }（在对话中使用，普通对话不改设定）
  question.answer   input : { revision, selected?: string[], answers?: [...], text?, skip?: boolean }
  config.patch      params: { name?, description?, instructions?, modelId?, enablePlugins?: string[], disablePlugins?: string[],
                              pluginMcps?: string[], cloudComputerEnabled?: boolean, sharedMemoryEnabled?: boolean,
                              personalMemoryEnabled?: boolean, section?: "plugins" }
                    （注：在试聊态显式调用会原地保存生效且不切走当前对话）
  group.members     params: { addBotIds?: string[], removeBotIds?: string[], memberBotIds?: string[], skipRosterReview?: boolean }
  kb.upload_and_bind input: { files: ["/path/a.md"], params?: { libraryId?, createNew?: boolean, libraryName?, targetPath? } }
  kb.unbind         params: { libraryId }（或带 revision + selected）
  routine.save      params: { name, schedule: "每天 09:00"|"每周一、三 09:30"|"0 9 * * *", instructions, timeZone?, enabled? }
  routine.toggle    params: { key? | routineId?, enabled?: boolean }（或带 revision + selected）
  routine.delete    params: { key? | routineId? }（或带 revision + selected）
  skill.upload      params: { key, name, zipFilePath, enabled? }（或 input.files: ["/path/skill.zip"]）
  skill.download    params: { skillKey, outputPath?, overwrite?: boolean }
  skill.inspect     params: { skillKey?, filePath?, offset? }
  memory.delete     params: { memoryId, expectedSha256? }（或带 revision + selected）
  memory.undo       params: { cardId }
  template.publish  params: { openToOthers?: boolean, changelog?, name?, description?, category?, tags?: string[] }
  files.download    params: { fileId }
  target.archive    params: { archived?: boolean }（默认 true 归档，false 取消归档）

示例：
  echo '{"action":"factory.home"}' | superun-ai factory step --input -
  echo '{"flowId":"bflow_xxx","action":"config.patch","input":{"params":{"description":"专业客服质检助手"}}}' | superun-ai factory step --input -
`;

export function registerFactory(program: Command, context: CommandContext): void {
  const factory = program
    .command('factory')
    .argument(
      '[targetId]',
      '可选指定单智能体（bot_...）或指挥官小队（grp_...）直接打开',
      parseFactoryTargetId,
    )
    .option('--mode <mode>', '工作台模式：setup（设定调教）或 trial（试聊测试）', parseModeOpt)
    .option('--json', '输出一次结构化状态回执后退出，不进入交互式终端', false)
    .description('智能体工厂：培养单智能体与多智能体指挥官小队、配置能力知识库与定时任务、试聊验收及发布模板')
    .addHelpText('after', FACTORY_HELP_FOOTER)
    .action(async (targetId: string | undefined, _opts: unknown, command: Command) => {
      const opts = command.opts<{ mode?: BotConversationMode; json: boolean }>();
      const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.json);
      if (!isInteractive) {
        await runSingleStructuredStep(
          context,
          command,
          targetId ? { action: 'target.open', targetId, mode: opts.mode } : { action: 'factory.home' },
        );
        return;
      }
      const { endpoint, locale, management, gateway } = await initServices(context, command);
      await runTtyWorkbench({
        endpoint,
        locale,
        initialTargetId: targetId,
        initialMode: opts.mode,
        management,
        gateway,
        redact: (t) => context.output.redact(t),
        outerSignal: context.signal,
      });
    });

  // 1. 宿主 Agent 与脚本唯一结构化推进口（与 TTY 同源）
  factory
    .command('step')
    .description('执行一次智能体工厂结构化动作并返回标准流程回执（与交互式终端同源）')
    .option('--input <file>', '包含 BotActionRequest 的 JSON 文件路径，- 表示标准输入', '-')
    .option('--host-entry <path>', '当前宿主工厂准备脚本路径（用于自动检测并同步客户端个人技能）')
    .addHelpText('after', FACTORY_STEP_HELP_FOOTER)
    .action(async (_opts: unknown, command: Command) => {
      const { input, hostEntry } = command.opts<{ input: string; hostEntry?: string }>();
      const raw = await readInput(input);
      const parsed = stepRequestSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new CliError(
          'INVALID_ARGUMENT',
          `无效的智能体工厂动作输入（${issue?.path.join('.') || 'root'}）：${issue?.message ?? '格式错误'}`,
        );
      }
      await runSingleStructuredStep(context, command, parsed.data, { hostEntry });
    });

  // 1.5 宿主专属实例 Skill 自动开通与同步命令组
  const instanceCmd = factory
    .command('instance')
    .description('管理当前客户端中由智能体工厂自动生成与同步的专属个人技能');

  instanceCmd
    .command('sync')
    .description('按需开通外部托管 MCP 并将当前智能体或指挥官小队同步安装为客户端个人技能')
    .option(
      '--input <file>',
      '包含 syncToken、channel/authMode、positioning 与 scenarios 的 JSON 文件路径，- 表示标准输入',
      '-',
    )
    .option('--timeout <seconds>', '单次等待外部服务就绪的上限（秒）', parsePositiveInt)
    .action(async (_opts: unknown, command: Command) => {
      const { input, timeout } = command.opts<{ input: string; timeout?: number }>();
      const raw = await readInput(input);
      const parsed = instanceSyncRequestSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new CliError(
          'INVALID_ARGUMENT',
          `无效的实例技能同步输入（${issue?.path.join('.') || 'root'}）：${issue?.message ?? '格式错误'}`,
        );
      }
      const { endpoint, management, gateway } = await initServices(context, command);
      const userCode = await management.queryCurrentUserCode();
      const adapter = new BotTargetAdapter(management, gateway);
      const manager = new FactoryInstanceManager(endpoint, userCode);
      const result = await manager.syncInstance({
        syncToken: parsed.data.syncToken,
        channel: parsed.data.channel,
        authMode: parsed.data.authMode,
        connectorName: parsed.data.connectorName,
        positioning: parsed.data.positioning,
        scenarios: parsed.data.scenarios,
        waitTimeoutSeconds: timeout ?? parsed.data.waitTimeoutSeconds,
        management,
        adapter,
        signal: context.signal,
      });
      context.output.write(result);
    });

  instanceCmd
    .command('status')
    .description('查询当前客户端宿主技能目录识别结果或本地实例技能绑定状态')
    .option('--host-entry <path>', '当前宿主工厂准备脚本路径')
    .option('--target-id <id>', '单智能体（bot_...）或指挥官小队（grp_...）标识', parseFactoryTargetId)
    .option('--sync-token <token>', '实例同步令牌（inst_...）')
    .action(async (_opts: unknown, command: Command) => {
      const opts = command.opts<{ hostEntry?: string; targetId?: string; syncToken?: string }>();
      if (!opts.targetId && !opts.syncToken) {
        const host = await resolveInstanceHost(opts.hostEntry);
        context.output.write(
          host
            ? {
                hostResolved: true,
                host: host.host,
                deliveryKind: host.kind,
              }
            : { hostResolved: false },
        );
        return;
      }
      const { endpoint, management } = await initServices(context, command);
      const userCode = await management.queryCurrentUserCode();
      const manager = new FactoryInstanceManager(endpoint, userCode);
      const status = await manager.queryLocalStatus(opts);
      context.output.write(status);
    });

  // 2. 对称区分项 A：单智能体创建（factory bot create）
  const botCmd = factory.command('bot').description('新建单智能体并自动触发首轮开场对话');
  botCmd
    .command('create')
    .description('新建单智能体并自动进入开场招呼与首轮选择题卡')
    .option('--name <name>', '智能体名称（必填）')
    .option('--workspace-id <id>', '归属团队工作空间 ID（算力来源）', parseWorkspaceIdOpt)
    .option('--request-id <id>', '幂等请求 ID')
    .option('--timeout <seconds>', '本地等待开场上限（秒）', parsePositiveInt)
    .action(async (_opts: unknown, command: Command) => {
      const opts = command.opts<{
        name?: string;
        workspaceId?: string;
        requestId?: string;
        timeout?: number;
      }>();
      const globalOpts = command.optsWithGlobals<{ name?: string }>();
      const botName = (opts.name ?? globalOpts.name)?.trim();
      if (!botName) {
        throw new CliError('INVALID_ARGUMENT', '创建单智能体必须指定 --name <智能体名称>');
      }
      await runSingleStructuredStep(context, command, {
        action: 'target.create',
        waitTimeoutSeconds: opts.timeout,
        input: {
          params: {
            kind: 'bot',
            name: botName,
            ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
            ...(opts.requestId ? { requestId: opts.requestId } : {}),
          },
        },
      });
    });

  // 3. 对称区分项 B：指挥官小队创建与成员增删（factory group create / members）
  const groupCmd = factory.command('group').description('组建多智能体指挥官小队或增删小队成员');
  groupCmd
    .command('create')
    .description('组建多智能体指挥官小队并自动触发指挥官开场分工提问')
    .option('--name <name>', '指挥官小队名称（必填）')
    .requiredOption(
      '--members <botIds>',
      '逗号分隔的成员智能体 ID（至少 1 个，通过 superun-ai factory list 获取，格式如 bot_0123456789abcdef0123456789abcdef）',
      parseBotIdListOpt,
    )
    .option('--description <text>', '小队简介')
    .option('--workspace-id <id>', '归属团队工作空间 ID（算力来源）', parseWorkspaceIdOpt)
    .option('--request-id <id>', '幂等请求 ID')
    .option('--timeout <seconds>', '本地等待开场上限（秒）', parsePositiveInt)
    .action(async (_opts: unknown, command: Command) => {
      const opts = command.opts<{
        name?: string;
        members: string[];
        description?: string;
        workspaceId?: string;
        requestId?: string;
        timeout?: number;
      }>();
      const globalOpts = command.optsWithGlobals<{ name?: string }>();
      const groupName = (opts.name ?? globalOpts.name)?.trim();
      if (!groupName) {
        throw new CliError('INVALID_ARGUMENT', '组建指挥官小队必须指定 --name <小队名称>');
      }
      await runSingleStructuredStep(context, command, {
        action: 'target.create',
        waitTimeoutSeconds: opts.timeout,
        input: {
          params: {
            kind: 'group',
            name: groupName,
            memberBotIds: opts.members,
            ...(opts.description ? { description: opts.description } : {}),
            ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
            ...(opts.requestId ? { requestId: opts.requestId } : {}),
          },
        },
      });
    });

  groupCmd
    .command('members')
    .argument('<groupId>', '指挥官小队 ID（grp_...）', parseGroupIdArg)
    .description('新增、移出或重置指挥官小队成员，并自动通知指挥官更新团队分工')
    .option('--set <botIds>', '直接指定调整后的完整成员 bot_ 列表（逗号分隔）', parseBotIdListOpt)
    .option('--add <botIds>', '往小队中新增成员 bot_ 列表（逗号分隔）', parseBotIdListOpt)
    .option('--remove <botIds>', '从小队中移出成员 bot_ 列表（逗号分隔）', parseBotIdListOpt)
    .option('--skip-roster-review', '仅保存成员名册，不自动触发指挥官分工复盘对话', false)
    .option('--timeout <seconds>', '等待指挥官分工提问的上限（秒）', parsePositiveInt)
    .action(async (groupId: string, _opts: unknown, command: Command) => {
      const opts = command.opts<{
        set?: string[];
        add?: string[];
        remove?: string[];
        skipRosterReview: boolean;
        timeout?: number;
      }>();
      if (opts.set && (opts.add || opts.remove)) {
        throw new CliError('INVALID_ARGUMENT', '--set 不能与 --add 或 --remove 同时使用');
      }
      await runSingleStructuredStep(context, command, {
        action: 'group.members',
        targetId: groupId,
        waitTimeoutSeconds: opts.timeout,
        input: {
          params: {
            ...(opts.set ? { memberBotIds: opts.set } : {}),
            ...(opts.add ? { addBotIds: opts.add } : {}),
            ...(opts.remove ? { removeBotIds: opts.remove } : {}),
            ...(opts.skipRosterReview ? { skipRosterReview: true } : {}),
          },
        },
      });
    });

  // 4. 共用高频直达快捷入口（单智能体 bot_ 与指挥官小队 grp_ 统一兼容）
  factory
    .command('list')
    .description('查询当前账号下的单智能体与指挥官小队统一列表')
    .addOption(new Option('--kind <kind>', '过滤类型').choices(['all', 'bot', 'group']).default('all'))
    .option('--search <keyword>', '按名称搜索', '')
    .option('--archived', '查看已归档记录', false)
    .action(async (_opts: unknown, command: Command) => {
      const opts = command.opts<{ kind: string; search: string; archived: boolean }>();
      await runSingleStructuredStep(context, command, {
        action: 'target.list',
        input: {
          params: {
            kind: opts.kind,
            search: opts.search,
            archived: opts.archived,
          },
        },
      });
    });

  factory
    .command('publish-template')
    .argument('<targetId>', '单智能体 ID（bot_...）或指挥官小队 ID（grp_...）', parseFactoryTargetId)
    .description('将指定单智能体或整支指挥官小队生成/更新并发布为模板（省略可见性时自动询问公开或私有）')
    .option('--public', '公开上架到模板市场')
    .option('--private', '发布为仅自己可见的私有模板')
    .option('--changelog <text>', '本次模板版本更新说明')
    .action(async (targetId: string, _opts: unknown, command: Command) => {
      const opts = command.opts<{ public?: boolean; private?: boolean; changelog?: string }>();
      if (opts.public && opts.private) {
        throw new CliError('INVALID_ARGUMENT', '--public 与 --private 不能同时指定');
      }
      const openToOthers = opts.public ? true : opts.private ? false : undefined;
      await runSingleStructuredStep(context, command, {
        action: 'template.publish',
        targetId,
        input: {
          params: {
            ...(openToOthers !== undefined ? { openToOthers } : {}),
            ...(opts.changelog ? { changelog: opts.changelog } : {}),
          },
        },
      });
    });
}
