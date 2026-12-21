/** Agent 友好的独立结果、发布状态确认与接入引导，不改变普通会话的状态判断。@author xiuyu.yi */
import type { CreationResult, NextAction } from '../contracts/cli-output.js';
import type { SessionView } from '../contracts/node-wire.js';
import type { CreationRuntime } from '../runtime.js';
import {
  AGENT_FRIENDLY_SKILL_ID,
  LEGACY_AGENT_FRIENDLY_SKILL_ID,
  AgentFriendlyApi,
  type AgentFriendlyEnvironment,
  type AgentProjectMode,
  type AgentPublicationStatus,
  type ManagedAcceptedSetup,
} from '../api/agent-friendly-api.js';
import { pendingAutomaticTools } from '../auto-tools/registry.js';
import { buildProjectUrl } from '../config/runtime-config.js';
import { currentRound, roundContainingMessage, roundMessage } from './round-selector.js';
import { resolveState } from './state-resolver.js';
import { collectInteractions } from '../interactions/registry.js';
import { object, text } from '../contracts/value.js';
import { COMMAND_NAME } from '../config/constants.js';
import {
  agentFriendlyPrompt,
  debugEnvNotice,
  explicitDemoEnvNotice,
  sharedDatabaseDemoWarning,
} from './agent-friendly-prompts.js';
import { USER_CHOICE_INSTRUCTION } from './user-choice-guidance.js';

export type AgentFriendlyStage =
  'GENERATING' | 'NOT_READY' | 'CONFIRM_ENVIRONMENT' | 'READY' | 'INSTRUCTIONS';

export type AgentFriendlyResult = CreationResult & {
  agentFriendly: {
    stage: AgentFriendlyStage;
    environment?: AgentFriendlyEnvironment;
    projectMode?: AgentProjectMode;
    publicationStatus?: AgentPublicationStatus | 'unpublishedVersion';
    isUnpublished?: boolean;
    hasUnpublishedVersion?: boolean;
    useDemoEnvironment?: boolean;
    isolated?: boolean;
    managedLocked?: boolean;
    notice?: string;
    warning?: string;
    prompt?: string;
    options?: Array<{ value: string; label: string; description: string }>;
  };
};

export type ReadyAgentFriendlyOptions = {
  requestedEnv?: AgentFriendlyEnvironment;
  managedLocked?: boolean;
  keptSetup?: ManagedAcceptedSetup;
  hasPublishedWebsite?: boolean;
};

export type AgentFriendlyGuidanceOptions = {
  requestedEnv?: AgentFriendlyEnvironment;
  messageId?: string;
};

export function isAgentFriendlyRound(view: SessionView): boolean {
  return !!currentRound(view)?.userItems.some((item) =>
    [AGENT_FRIENDLY_SKILL_ID, LEGACY_AGENT_FRIENDLY_SKILL_ID].includes(
      text(object(item.payload.skillDisplay).skillId) ?? '',
    ),
  );
}

function baseChatCommand(service: CreationRuntime): string[] {
  return [
    COMMAND_NAME,
    '--endpoint',
    service.client.config.endpoint,
    '--locale',
    service.client.config.locale,
    'chat',
  ];
}

function buildStatusCommand(
  chatCommand: string[],
  sessionId: string,
  options: AgentFriendlyGuidanceOptions = {},
): string[] {
  return [
    ...chatCommand,
    'agent-friendly',
    '--status',
    ...(options.requestedEnv ? ['--env', options.requestedEnv] : []),
    ...(options.messageId ? ['--message-id', options.messageId] : []),
    '--',
    sessionId,
  ];
}

export function agentFriendlyGuidance(
  service: CreationRuntime,
  result: AgentFriendlyResult,
  options: AgentFriendlyGuidanceOptions = {},
): AgentFriendlyResult {
  const chatCommand = baseChatCommand(service);
  const command = [...chatCommand, 'agent-friendly'];
  const { stage, environment, projectMode, managedLocked } = result.agentFriendly;
  const recoveryMessageId = options.messageId ?? result.messageId;
  const statusCommand = buildStatusCommand(chatCommand, result.sessionId, {
    requestedEnv: options.requestedEnv,
    messageId: recoveryMessageId,
  });
  let actions: NextAction[];
  if (result.interactions.length) {
    // 沿用真实服务端提问和回复命令；回答后回到只读接入查询，保留原始环境与消息锚点，不重新生成。
    actions = service.withGuidance(result).nextActions.map((action) => ({
      ...action,
      instruction: `${action.instruction} 当前仍在准备 Agent 友好接入能力。回答并处理当前问题后，执行 ${statusCommand.join(' ')} 继续本次流程，不重新生成。`,
    }));
  } else if (stage === 'CONFIRM_ENVIRONMENT') {
    const confirmIntro = `先完整展示 messages 中的演示版本提示说明，然后用 agentFriendly.options 中的选项调用宿主原生单选工具，确认用户要使用演示版还是去准备线上版。${USER_CHOICE_INSTRUCTION} 不要跳过确认直接输出或安装演示版指令，也不要自动解锁、更新或发布。`;
    actions = [
      {
        action: 'USE_DEMO_VERSION',
        requiresUserInput: true,
        instruction: `${confirmIntro} 仅在用户明确选择“使用演示版”后执行此命令，获取演示版接入指令。`,
        command: [...command, '--env', 'debug', '--', result.sessionId],
      },
      ...(managedLocked
        ? [
            {
              action: 'UNLOCK_FOR_ONLINE_VERSION',
              requiresUserInput: true,
              command: buildStatusCommand(chatCommand, result.sessionId),
              url: buildProjectUrl(service.client.config.endpoint, result.sessionId),
              instruction: `${confirmIntro} 用户希望使用线上版本时，先引导用户到 url 对应的项目详情页确认解锁，再依次更新 Agent 友好并在运营中发布上线；不要代扣费或自动解锁。解锁后可执行此只读命令重新核对状态。`,
            },
          ]
        : [
            {
              action: 'UPDATE_AGENT_FRIENDLY',
              requiresUserInput: true,
              instruction: `${confirmIntro} 用户选择使用线上版且需要先更新 Agent 友好时执行此命令；更新完成后再引导上线运营。`,
              command: [...command, '--update', '--', result.sessionId],
            },
            {
              action: 'PUBLISH_FOR_ONLINE_VERSION',
              requiresUserInput: true,
              instruction: `${confirmIntro} 用户选择使用线上版且直接去发布上线时执行此命令，沿用现有上线运营流程完成发布后再重新获取线上版接入指令。`,
              command: [...chatCommand, 'publish', 'status', '--for-launch', '--', result.sessionId],
            },
          ]),
    ];
  } else if (stage === 'INSTRUCTIONS' && environment) {
    const envNote =
      environment === 'debug'
        ? '当前为演示版本接入指令，请保留 messages 中的演示版本提示说明，不要宣称已连接正式线上环境。'
        : '';
    const sharedDbNote = result.agentFriendly.warning ? `${result.agentFriendly.warning} ` : '';
    const staticNote =
      projectMode === 'static_only'
        ? '本项目为纯静态只读项目，免登录通过 HTTP GET 读取即可，无需安装 Node.js、superun-cli 或本地 MCP。'
        : '先检查宿主能力，浏览器登录由用户完成，拿到真实只读查询结果才可宣布成功。';
    const display = `${envNote}${sharedDbNote}先展示 messages：在一个文本代码块中完整展示接入指令原文，不摘要、不截断、不把命令中的 URL 改成 Markdown 链接、不生成文件。展示指令不等于执行安装，指令准备完成不等于已接入。随后用以下选项和说明调用宿主原生选择工具，不改写选项和说明：\n- **接入当前会话**：我在当前会话中完成配置和查询验证。\n- **接入到新会话**：我新开一个会话，将完整指令交给它执行。\n- **接入其他 AI 应用**：复制上述完整指令，到目标应用中发送。\n${USER_CHOICE_INSTRUCTION}`;
    const read = [...command, '--env', environment, '--', result.sessionId];
    actions = [
      {
        action: 'CONNECT_CURRENT_APP',
        requiresUserInput: true,
        command: read,
        instruction: `${display} 用户明确选择“接入当前会话”后，由当前宿主 Agent 执行 messages 代码块中的完整指令（与 agentFriendly.prompt 相同），无需用户再复制发送；${staticNote} 不要将安装指令发回 superun 项目 chat。command 仅重新读取指令，不执行安装。`,
      },
      {
        action: 'CONNECT_NEW_CONVERSATION',
        requiresUserInput: true,
        command: read,
        instruction: `${display} 用户明确选择“接入到新会话”且宿主提供真实的新会话工具时，才把 messages 代码块中的完整指令交给新会话；不传当前研发历史或 PAT。没有该工具就说明不支持，让用户选择当前会话继续或自行复制。不能用 superun 新建项目冒充宿主新会话。command 仅重新读取指令。`,
      },
      {
        action: 'CONNECT_OTHER_AI_APP',
        requiresUserInput: true,
        command: read,
        instruction: `${display} 用户选择“接入其他 AI 应用”后，提示复制当前完整指令，到目标应用发送；不自动在本机执行或创建会话。command 仅重新读取指令。`,
      },
    ];
  } else {
    actions = [
      {
        action: stage === 'GENERATING' ? 'WAIT_AGENT_FRIENDLY' : 'QUERY_AGENT_FRIENDLY',
        requiresUserInput: stage !== 'GENERATING',
        instruction:
          stage === 'GENERATING'
            ? '展示当前任务的实际进度，继续等待生成及后台任务收尾；不要重复发送生成消息，不提前输出接入指令。'
            : '如实展示当前未就绪的原因；此命令只查询状态，不重复生成，不声称已经开启或接入。',
        command: statusCommand,
      },
    ];
  }
  return { ...result, nextActions: actions };
}

export function agentFriendlyNotReady(sessionId: string, notice: string): AgentFriendlyResult {
  return {
    state: 'NEEDS_INPUT',
    sessionId,
    messages: [{ id: `${sessionId}:agent-friendly:notice`, role: 'assistant', text: notice }],
    interactions: [],
    progress: [],
    agentFriendly: { stage: 'NOT_READY', notice },
  };
}

export async function readyAgentFriendly(
  service: CreationRuntime,
  api: AgentFriendlyApi,
  view: SessionView,
  options: ReadyAgentFriendlyOptions = {},
): Promise<AgentFriendlyResult> {
  const sessionId = view.session.sessionId;
  const locale = service.client.config.locale;
  const managedLocked = options.managedLocked === true;
  const base = { sessionId, topic: view.session.topic, interactions: [], progress: [] };
  const pub = await api.publicationStatus({
    sessionId,
    publicStatus: view.session.publicStatus,
    sessionKey: options.keptSetup?.appName ?? view.session.sessionKey,
    hasPublishedWebsite: options.hasPublishedWebsite,
  });

  if (options.requestedEnv !== 'debug') {
    if (pub.publicationStatus === 'unavailable') {
      return agentFriendlyGuidance(
        service,
        agentFriendlyNotReady(sessionId, '暂时无法获取项目发布状态，请稍后重试。'),
        { requestedEnv: options.requestedEnv },
      );
    }
    if (pub.publicationStatus === 'domainUnavailable') {
      return agentFriendlyGuidance(
        service,
        agentFriendlyNotReady(
          sessionId,
          '当前项目尚未取得可用的正式线上访问域名，暂无法生成线上版接入指令；请核对发布配置后重试，或使用 --env debug 获取演示版。',
        ),
        { requestedEnv: options.requestedEnv },
      );
    }
  }

  // 未发布或存在未发布更新时，显式请求正式版直接拒绝，避免混用当前研发配置与旧线上清单。
  if (options.requestedEnv === 'production' && (pub.isUnpublished || pub.hasUnpublishedVersion)) {
    const reason = pub.isUnpublished
      ? '当前项目尚未发布上线，无法获取正式线上版接入指令；请先上线运营，或传 --env debug 使用演示版。'
      : '当前项目存在未发布的新版本，为避免配置与线上版本不一致，暂不直接输出旧线上版指令；请先更新 Agent 友好并在运营中重新发布上线，或传 --env debug 使用演示版。';
    return agentFriendlyGuidance(
      service,
      agentFriendlyNotReady(sessionId, `${debugEnvNotice({ managedLocked, locale })}\n\n${reason}`),
      { requestedEnv: options.requestedEnv },
    );
  }

  // 未发布或存在未发布更新时，默认先弹确认，不直接静默交付指令。
  if (!options.requestedEnv && pub.useDemoEnvironment) {
    const notice = debugEnvNotice({ managedLocked, locale });
    const title = pub.isUnpublished ? '项目有更新尚未发布' : '存在未发布的新版本';
    const confirmOptions = managedLocked
      ? [
          {
            value: 'demo',
            label: '使用演示版',
            description: '使用当前演示版本配置生成接入指令。',
          },
          {
            value: 'unlock_online',
            label: '取消（先解锁并发布上线）',
            description: '先前往项目详情页确认解锁，再更新 Agent 友好并在运营中发布上线。',
          },
        ]
      : [
          {
            value: 'demo',
            label: '使用演示版',
            description: '使用当前演示版本配置生成接入指令。',
          },
          {
            value: 'online',
            label: '使用线上版',
            description: '先开启或更新 Agent 友好并在运营中发布上线，再获取正式线上版接入指令。',
          },
        ];
    return agentFriendlyGuidance(service, {
      ...base,
      state: 'NEEDS_SELECTION',
      messages: [
        {
          id: `${sessionId}:agent-friendly:confirm-env`,
          role: 'assistant',
          text: `${title}\n\n${notice}`,
        },
      ],
      agentFriendly: {
        stage: 'CONFIRM_ENVIRONMENT',
        environment: 'debug',
        publicationStatus: pub.hasUnpublishedVersion ? 'unpublishedVersion' : pub.publicationStatus,
        isUnpublished: pub.isUnpublished,
        hasUnpublishedVersion: pub.hasUnpublishedVersion,
        useDemoEnvironment: true,
        managedLocked,
        notice,
        options: confirmOptions,
      },
    });
  }

  const targetEnv: AgentFriendlyEnvironment =
    options.requestedEnv ?? (pub.useDemoEnvironment ? 'debug' : 'production');
  const connection = await api.connection({
    sessionId,
    appName: text(view.session.sessionKey) ?? '',
    environment: targetEnv,
    publishedOrigin: pub.publishedOrigin,
    publishedSupabaseUrl: pub.publishedSupabaseUrl,
    keptSetup: options.keptSetup,
  });
  const prompt = agentFriendlyPrompt(connection, { locale });
  const demoNotice =
    targetEnv === 'debug'
      ? pub.useDemoEnvironment
        ? debugEnvNotice({ managedLocked, locale })
        : explicitDemoEnvNotice(locale)
      : undefined;
  const sharedWarning =
    targetEnv === 'debug' && connection.projectMode === 'hybrid' && connection.isolated === false
      ? sharedDatabaseDemoWarning(locale)
      : undefined;
  const headerLines = [demoNotice, sharedWarning, '复制下面整段内容，发送到你要接入的 AI 应用。'].filter(
    Boolean,
  );

  return agentFriendlyGuidance(service, {
    ...base,
    state: 'COMPLETED',
    messages: [
      {
        id: `${sessionId}:agent-friendly:${targetEnv}`,
        role: 'assistant',
        text: `${headerLines.join('\n\n')}\n\n\`\`\`text\n${prompt}\n\`\`\``,
      },
    ],
    agentFriendly: {
      stage: 'INSTRUCTIONS',
      environment: targetEnv,
      projectMode: connection.projectMode,
      publicationStatus: pub.hasUnpublishedVersion ? 'unpublishedVersion' : pub.publicationStatus,
      isUnpublished: pub.isUnpublished,
      hasUnpublishedVersion: pub.hasUnpublishedVersion,
      useDemoEnvironment: pub.useDemoEnvironment,
      ...(connection.projectMode === 'hybrid' && connection.isolated !== undefined
        ? { isolated: connection.isolated }
        : {}),
      managedLocked,
      ...(demoNotice ? { notice: demoNotice } : {}),
      ...(sharedWarning ? { warning: sharedWarning } : {}),
      prompt,
    },
  });
}

export type ExpectedRoundStatus = 'missing' | 'running' | 'failed' | 'completed';

/**
 * 精确定位指定消息所在轮次及其真实状态；支持独立 sub_agent_report 回执（须有明确父子关联证据）。
 */
export async function inspectExpectedRound(
  service: CreationRuntime,
  view: SessionView,
  expectedMessageId: string,
): Promise<ExpectedRoundStatus> {
  const targetRound = roundContainingMessage(view, expectedMessageId);
  if (!targetRound) return 'missing';
  if (targetRound.status === 'failed' || targetRound.status === 'interrupted') return 'failed';
  if (targetRound.status !== 'completed') return 'running';

  const latestRound = currentRound(view);
  if (!latestRound || latestRound.roundId === targetRound.roundId) return 'completed';

  const latestBusinessType = roundMessage(view, latestRound)?.roundExtra?.business_type;
  const isSubReport =
    Boolean(latestRound.meta?.subAgentReport) ||
    ['sub_agent_report', 'background_task_report'].includes(String(latestBusinessType));
  if (!isSubReport) return 'completed';

  const childId = text(latestRound.meta?.subAgentReportFrom);
  let parentId: string | undefined;
  if (childId) {
    parentId = await service.taskProgress.parentReplyMessageId(view.session.sessionId, childId);
  } else if (latestRound.anchorUserMessageId) {
    parentId = await service.autoTestTasks.reportParent(view, latestRound.anchorUserMessageId);
  }
  if (!parentId) {
    // 关联未知时不能乐观放行失败或运行中的回执，避免拿历史 ENABLED 冒充更新成功。
    if (latestRound.status === 'failed' || latestRound.status === 'interrupted') return 'failed';
    return latestRound.status === 'completed' ? 'completed' : 'running';
  }

  const targetReplyId = roundMessage(view, targetRound)?.messageId;
  const parentRound = roundContainingMessage(view, parentId);
  const belongsToTarget =
    parentId === expectedMessageId ||
    (targetReplyId !== undefined && parentId === targetReplyId) ||
    parentRound?.roundId === targetRound.roundId;
  if (!belongsToTarget) return 'completed';

  if (latestRound.status === 'failed' || latestRound.status === 'interrupted') return 'failed';
  return latestRound.status === 'completed' ? 'completed' : 'running';
}

/** 只包装 Agent 友好命令的等待结果；就绪后只返回轻量 READY，由外层统一执行一次交付解析。 */
export async function projectAgentFriendlyGeneration(
  service: CreationRuntime,
  api: AgentFriendlyApi,
  view: SessionView,
  options: {
    expectedMessageId?: string;
    readOnly?: boolean;
    requestedEnv?: AgentFriendlyEnvironment;
  } = {},
): Promise<AgentFriendlyResult> {
  const guidanceOptions: AgentFriendlyGuidanceOptions = {
    requestedEnv: options.requestedEnv,
    messageId: options.expectedMessageId,
  };
  if (options.readOnly && pendingAutomaticTools(view).length > 0) {
    return agentFriendlyGuidance(
      service,
      agentFriendlyNotReady(
        view.session.sessionId,
        '当前项目存在待处理的自动工具步骤，只读查询不代为提交写回复；请先处理当前任务后再查询。',
      ),
      guidanceOptions,
    );
  }

  const activeSubagentWork = await service.taskProgress.hasPendingSubagentWork(view.session.sessionId);
  let expectedStatus: ExpectedRoundStatus | undefined;
  if (options.expectedMessageId) {
    expectedStatus = await inspectExpectedRound(service, view, options.expectedMessageId);
    if (expectedStatus === 'failed') {
      return agentFriendlyGuidance(
        service,
        agentFriendlyNotReady(
          view.session.sessionId,
          '本次 Agent 友好准备或更新任务执行失败或已中断，未交付旧版接入指令；请查看会话原因后重试。',
        ),
        guidanceOptions,
      );
    }
  }

  // 主会话、子任务和目标更新轮都已真实结束且技能已开启时，返回轻量 READY 交由外层统一交付。
  if (
    view.session.status === 3 &&
    !activeSubagentWork &&
    (!expectedStatus || expectedStatus === 'completed') &&
    (await api.enabled(view.session.sessionId))
  ) {
    return {
      state: 'COMPLETED',
      sessionId: view.session.sessionId,
      topic: view.session.topic,
      messageId: options.expectedMessageId,
      messages: [],
      interactions: [],
      progress: [],
      agentFriendly: { stage: 'READY' },
    };
  }

  // 仅在目标消息尚未入流时直接等待；目标轮运行中须继续解析真实交互，避免吞掉待回答问题。
  if (expectedStatus === 'missing') {
    const taskProgress = await service.taskProgress.read(view, []);
    return agentFriendlyGuidance(
      service,
      {
        state: 'RUNNING',
        sessionId: view.session.sessionId,
        topic: view.session.topic,
        messageId: options.expectedMessageId,
        messages: [],
        interactions: [],
        progress: [],
        taskProgress,
        agentFriendly: { stage: 'GENERATING' },
      },
      guidanceOptions,
    );
  }

  const round = currentRound(view);
  const businessType = roundMessage(view, round)?.roundExtra?.business_type;
  const isReceipt =
    round?.meta?.subAgentReport ||
    ['sub_agent_report', 'background_task_report'].includes(String(businessType));
  let result: CreationResult;
  if (isReceipt) {
    // 本入口已确定是能力生成，回执只参与生命周期和真实提问，不触发审查/测试来源回溯。
    const current = { ...view, activeSubagentWork };
    result = resolveState(current, collectInteractions(current));
    result.taskProgress = await service.taskProgress.read(current, [], result.interactions);
  } else result = await service.inspect(view);

  const featureSelection =
    result.state === 'NEEDS_INPUT' &&
    result.interactions.length > 0 &&
    result.interactions.every((item) => item.kind === 'SELECT_FEATURES') &&
    result.taskProgress?.activeCount === 0;
  if (
    (result.state === 'COMPLETED' || featureSelection) &&
    (!expectedStatus || expectedStatus === 'completed')
  ) {
    if (await api.enabled(view.session.sessionId)) {
      return {
        state: 'COMPLETED',
        sessionId: view.session.sessionId,
        topic: view.session.topic,
        messageId: options.expectedMessageId ?? result.messageId,
        messages: [],
        interactions: [],
        progress: [],
        agentFriendly: { stage: 'READY' },
      };
    }
    return agentFriendlyGuidance(
      service,
      agentFriendlyNotReady(
        view.session.sessionId,
        '本轮执行已结束，但尚未确认 Agent 友好技能已开启，请查询状态或查看本轮执行结果。',
      ),
      guidanceOptions,
    );
  }
  return agentFriendlyGuidance(
    service,
    {
      ...result,
      messages:
        result.interactions.length || !['RUNNING', 'QUEUED'].includes(result.state) ? result.messages : [],
      agentFriendly: {
        stage: ['RUNNING', 'QUEUED', 'NEEDS_INPUT'].includes(result.state) ? 'GENERATING' : 'NOT_READY',
      },
    },
    guidanceOptions,
  );
}
