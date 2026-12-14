/** 阶段感知渐进式动作路由引擎（StageRouter）：让零基础用户每一步都知道接下来能做什么。 */
import type { BotConversationMode } from '../transport/bot-gateway-client.js';
import type { ProjectedBotSnapshot } from './message-projector.js';
import type { ExecutableBotAction, FlowState, WorkbenchDigest } from './contracts.js';
import type { LoadedFactoryTarget } from './target-adapter.js';
import { projectPendingQuestionInputSpec } from './question-mapper.js';
import { PAGED_CHOICE_INSTRUCTION } from '../conversation/user-choice-guidance.js';

const NO_INTERNAL_SHELL_RULE =
  '动作标识、flowId 与 JSON 输入供接入 Agent 内部执行，不是用户菜单，不要向用户解释或要求用户执行 Shell。';

export function buildGuidanceBlock(
  actions: ExecutableBotAction[],
  heading = '接下来，你可以：',
): {
  heading: string;
  markdown: string;
  options: Array<{ index: number; action: ExecutableBotAction['id']; label: string; description?: string }>;
} {
  const options = actions.map((act, idx) => ({
    index: idx + 1,
    action: act.id,
    label: act.label,
    ...(act.description ? { description: act.description } : {}),
  }));
  const lines = [
    heading,
    ...options.map((opt) => `- **${opt.label}**${opt.description ? `：${opt.description}` : ''}`),
  ];
  return {
    heading,
    markdown: lines.join('\n'),
    options,
  };
}

export function buildLobbyInstruction(
  kind: 'home' | 'list' | 'create_text' | 'create_choice' | 'recovery_unknown',
  guidanceMarkdown?: string,
): string {
  if (kind === 'list') {
    return `${NO_INTERNAL_SHELL_RULE} 先简洁告知查询到的单智能体与指挥官小队数量，再用宿主原生选择工具让用户单选目标（绝不默认替用户选最近项）。`;
  }
  if (kind === 'create_text') {
    return `${NO_INTERNAL_SHELL_RULE} 向用户展示提示语并等待用户输入名称或必要信息后再提交，不要替用户臆造名称，严禁展示完成态菜单。`;
  }
  if (kind === 'create_choice') {
    return `${NO_INTERNAL_SHELL_RULE} 使用宿主原生选择工具完整展示可选成员列表（支持多选）并携带 inputSpec.revision 提交，不代选，严禁展示完成态菜单。${PAGED_CHOICE_INSTRUCTION}`;
  }
  if (kind === 'recovery_unknown') {
    return `${NO_INTERNAL_SHELL_RULE} 目标对象已创建成功（严禁重复创建），但后续开场或本地状态持久化中断；如实告知原因与 targetId，并按恢复动作继续等待或核对状态。`;
  }
  const guideClause = guidanceMarkdown
    ? `\n务必原样展示以下入口引导（不得省略、合并或改名）；若宿主支持原生选择工具，汇总为一道单选收答：\n${guidanceMarkdown}`
    : '再完整展示当前入口选项供用户选择（若宿主支持原生选择工具，汇总为一道单选收答）。';
  return `【必须展示后续引导】先用一句话介绍智能体工厂能力地图（单智能体 / 指挥官小队 / 知识库与能力装备 / 发布模板）。${guideClause}\n${NO_INTERNAL_SHELL_RULE}`;
}

export function buildReceiptInstruction(options: {
  target: LoadedFactoryTarget;
  mode: BotConversationMode;
  state: FlowState;
  actions: ExecutableBotAction[];
  guidance?: { heading: string; markdown: string };
  hasPendingLocalChoice?: boolean;
  isSubmenu?: boolean;
}): string {
  const { target, mode, state, actions, guidance, hasPendingLocalChoice, isSubmenu } = options;

  if (state === 'RUNNING' || state === 'UNKNOWN') {
    const autoWait = actions[0]?.id === 'turn.wait' && !actions[0].requiresUserDecision;
    if (autoWait) {
      return `${NO_INTERNAL_SHELL_RULE} 远端智能体仍在执行中（CLI 无法反向推送）。不要展示后置菜单，先展示已收到的最新过程说明，并立即静默调用 turn.wait 持续阻塞等待直至本轮产出回复、出题、需授权或失败。`;
    }
    return `${NO_INTERNAL_SHELL_RULE} 当前操作尚未确认最终落库或仍在后台运行，请如实向用户说明当前状态与风险提示，不展示后置完成菜单，按提供的恢复动作确认后再继续。`;
  }

  if (state === 'WAITING_INPUT') {
    const promptKind = hasPendingLocalChoice ? '本地配置/确认选择卡' : '服务端选择题卡';
    return `${NO_INTERNAL_SHELL_RULE} 先按 messages 顺序展示智能体本轮说明及配置保存结果（如有），再完整展示当前${promptKind}（保留全部选项、说明及自由补充/跳过能力；宿主支持原生选择工具时调用原生选择收答），严禁展示后置主菜单。${PAGED_CHOICE_INSTRUCTION} 必须携带当前 inputSpec.revision 提交用户真实作答，不代选、不自动跳过。`;
  }

  if (state === 'WAITING_AUTH') {
    return `${NO_INTERNAL_SHELL_RULE} 先展示智能体说明与第三方连接器浏览器授权链接，引导用户在浏览器自行完成授权后再确认继续；不替用户完成外部授权，严禁展示后置主菜单。`;
  }

  if (state === 'FAILED') {
    return `${NO_INTERNAL_SHELL_RULE} 如实向用户展示本轮中断或失败原因（若为算力不足明确提示充值或切换工作空间），仅提供当前恢复重试选项，不展示完成态菜单。`;
  }

  // COMPLETED —— 强约束必显引导，禁止跳过或省略
  const parts: string[] = [
    '【必须展示后续引导】整轮已结束：先按 messages 顺序原样展示本轮回复及配置保存变更（verification.configDiff，如有）。',
  ];

  if (guidance) {
    parts.push(
      isSubmenu
        ? `当前位于子功能面板，请务必在回复末尾原样展示以下操作引导（不得省略、不代做写操作）：\n${guidance.markdown}`
        : `然后务必在回复末尾原样展示以下引导（不得省略、合并或改名）；若宿主有原生选择工具，可将这 ${actions.length} 项汇总为一道单选收答，同时明确允许用户直接打字继续：\n${guidance.markdown}`,
    );
  } else if (isSubmenu) {
    parts.push(
      `当前位于子功能面板，请将 actions 中的 ${actions.length} 个操作选项完整呈现给用户选择（不省略、不代做写操作）。`,
    );
  }

  if (mode === 'trial') {
    parts.push(
      '补充路由：当前处于「在对话中使用」模式，普通对话（trial.send）不会改动设定；说「开启新对话 / 清空重测」直接调用 trial.reset；用户显式要求修改简介/插件/知识库/定时任务/成员时直接调用对应写动作，CLI 会原地保存生效且不切走当前对话；如需通过对话重新调教规则，请引导选择「进入设置模式重新设置」（setup.switch）。',
    );
  } else if (!isSubmenu) {
    parts.push(
      target.kind === 'group'
        ? '补充路由：无论刚完成对话设定还是配置修改，都必须展示上述引导；用户直接打字等同「继续设置」（setup.send）；直接说上传知识库、开关内置能力、管定时任务、查记忆、管技能包、看云电脑、管理小队成员或查用量时直调对应动作。'
        : '补充路由：无论刚完成对话设定还是配置修改，都必须展示上述引导；用户直接打字等同「继续设置」（setup.send）；直接说上传知识库、开关内置能力、管定时任务、查记忆、管技能包、看云电脑或查用量时直调对应动作。',
    );
  }

  parts.push(NO_INTERNAL_SHELL_RULE);
  return parts.join('\n');
}

export function buildLobbyActions(counts: { botCount: number; groupCount: number }): ExecutableBotAction[] {
  const total = counts.botCount + counts.groupCount;
  const actions: ExecutableBotAction[] = [
    {
      id: 'target.create',
      label: '新建单智能体',
      description: '从零开始通过几轮选择题培养专属智能体',
      category: 'primary',
      requiresUserDecision: true,
      presetInput: { params: { kind: 'bot' } },
      inputSpec: {
        kind: 'text',
        prompt: '请输入新智能体的名称（例如“客服质检员”或“小红书爆款策划师”）',
      },
    },
    {
      id: 'target.create',
      label: '组建多智能体指挥官小队',
      description:
        counts.botCount > 0
          ? `从已有的 ${counts.botCount} 个单智能体中勾选队友，由指挥官统筹拆解目标、派活与汇总`
          : '由指挥官统筹多个单智能体分工协作（需先拥有至少 1 个单智能体成员）',
      category: 'primary',
      requiresUserDecision: true,
      presetInput: { params: { kind: 'group' } },
      inputSpec: {
        kind: 'text',
        prompt: '请输入指挥官小队的名称（例如“内容增长小队”）',
      },
    },
  ];

  if (total > 0) {
    actions.push({
      id: 'target.list',
      label: '打开已有的智能体或指挥官',
      description: '从列表中单选一个对象进入工作台继续调教、试聊或发布模板',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    });
  }

  return actions;
}

export function buildStageActions(options: {
  target: LoadedFactoryTarget;
  mode: BotConversationMode;
  snapshot: ProjectedBotSnapshot;
  digest: WorkbenchDigest;
  connectorAuthUrl?: string;
}): ExecutableBotAction[] {
  const { target, mode, snapshot, digest, connectorAuthUrl } = options;

  // 1. 正在等待用户回答服务端选择题卡
  if (snapshot.state === 'WAITING_INPUT' && snapshot.pendingInteraction) {
    return [
      {
        id: 'question.answer',
        label: '回答当前选择题卡',
        description: '直接选择编号、自由输入其他要求或跳过此题',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: projectPendingQuestionInputSpec(snapshot.pendingInteraction),
      },
    ];
  }

  // 2. 正在等待用户完成第三方连接器浏览器 OAuth 授权
  if (snapshot.state === 'WAITING_AUTH' && snapshot.pendingConnector) {
    const card = snapshot.pendingConnector;
    const authActions: ExecutableBotAction[] = [];
    if (!connectorAuthUrl && card.actionId) {
      authActions.push({
        id: 'connector.authorize',
        label: `重新获取「${card.connectorKey}」浏览器授权链接`,
        description: '当前暂未拉取到授权跳转地址，选择此项重新请求 OAuth 链接',
        category: 'primary',
        requiresUserDecision: true,
        presetInput: {
          params: {
            cardId: card.cardId,
            actionId: card.actionId,
          },
        },
        inputSpec: { kind: 'none' },
      });
    }
    authActions.push(
      {
        id: 'connector.confirm',
        label: `已完成「${card.connectorKey}」浏览器授权，验证并继续任务`,
        description: connectorAuthUrl
          ? '请先在浏览器打开授权链接完成授权，再选择此项唤醒智能体继续执行'
          : '完成第三方授权后选择此项校验连接并自动继续',
        category: 'primary',
        requiresUserDecision: true,
        presetInput: {
          params: {
            cardId: card.cardId,
            actionId: card.actionId,
            cancel: false,
          },
        },
        inputSpec: {
          kind: 'oauth',
          connectorKey: card.connectorKey,
          ...(connectorAuthUrl ? { authorizationUrl: connectorAuthUrl } : {}),
          cardId: card.cardId,
          ...(card.actionId ? { actionId: card.actionId } : {}),
          ...(card.expiresAt ? { expiresAt: card.expiresAt } : {}),
        },
      },
      {
        id: 'connector.confirm',
        label: `暂不授权「${card.connectorKey}」，取消此连接请求`,
        description: '跳过本次第三方连接授权，继续对话',
        category: 'recovery',
        requiresUserDecision: true,
        presetInput: {
          params: {
            cardId: card.cardId,
            actionId: card.actionId,
            cancel: true,
          },
        },
        inputSpec: { kind: 'none' },
      },
    );
    return authActions;
  }

  // 3. 运行中或结果待确认（如本地等待超时返回）
  if (snapshot.state === 'RUNNING' || snapshot.state === 'UNKNOWN') {
    return [
      {
        id: 'turn.wait',
        label: '继续等待当前任务完成',
        description: '不重复发送消息，继续订阅事件流等待智能体回复或出题',
        category: 'primary',
        requiresUserDecision: false,
        inputSpec: { kind: 'none' },
      },
      {
        id: mode === 'trial' ? 'trial.send' : 'setup.send',
        label: '在运行期间补充说明（插话）',
        description: '无需停止当前任务，直接向会话补充要求',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: { kind: 'text', prompt: '请输入要补充发送的内容', allowFiles: true },
      },
      {
        id: 'turn.stop',
        label: '终止当前远端运行任务',
        description: '显式中断云端正在执行的当前轮次',
        category: 'recovery',
        requiresUserDecision: true,
        inputSpec: { kind: 'none' },
      },
    ];
  }

  // 4. 失败恢复
  if (snapshot.state === 'FAILED') {
    const isBalance = snapshot.failureReason === 'insufficient_balance';
    return [
      {
        id: mode === 'trial' ? 'trial.send' : 'setup.send',
        label: isBalance ? '充值算力后重新发送消息' : '重新发送消息重试',
        description: isBalance
          ? '当前工作空间或个人账户算力不足，请先充值或切换算力空间后再试'
          : '当前轮执行中断，可再次发送指令继续',
        category: 'recovery',
        requiresUserDecision: true,
        inputSpec: { kind: 'text', prompt: '请输入要发送的消息', allowFiles: true },
      },
      ...(mode === 'trial'
        ? [
            {
              id: 'setup.switch' as const,
              label: '切回设定调教模式',
              description: '回到设定会话检查或修改配置',
              category: 'recovery' as const,
              requiresUserDecision: true,
              inputSpec: { kind: 'none' as const },
            },
          ]
        : []),
    ];
  }

  // 5. COMPLETED —— 在对话中使用（TRIAL）：严格收敛为 3 项主干出口
  const hasLinkedTemplate = Boolean(digest.slots.distribution.linkedTemplate?.templateId);
  const publishLabel = hasLinkedTemplate ? '更新已发布模板' : '发布为模板';
  const publishDesc =
    target.kind === 'group'
      ? '将整支指挥官小队发布为公开市场模板或仅自己可见的私有模板'
      : '将当前配置发布为公开市场模板或仅自己可见的私有模板';

  if (mode === 'trial') {
    return [
      {
        id: 'trial.send',
        label: '继续对话',
        description: '直接提下一个任务或追问',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: { kind: 'text', prompt: '请输入要测试或处理的真实任务', allowFiles: true },
      },
      {
        id: 'setup.switch',
        label: '进入设置模式重新设置',
        description: '切回设定调教模式，重新调整指令、知识库、能力或小队分工',
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: { kind: 'none' },
      },
      {
        id: 'template.publish',
        label: publishLabel,
        description: publishDesc,
        category: 'distribution',
        requiresUserDecision: true,
        inputSpec: { kind: 'none' },
      },
    ];
  }

  // 6. COMPLETED —— 设定调教模式（SETUP）：未成型 3 项，已就绪 4 项
  const unenabledNames = digest.slots.abilities.availablePlugins
    .map((p) => p.label)
    .slice(0, 3)
    .join('/');
  const capabilityLabel = '配置能力与资料';
  const capabilityDesc = unenabledNames
    ? `查看当前配置、上传知识库、开启 ${unenabledNames} 等内置能力、定时任务、记忆、云电脑或查用量${target.kind === 'group' ? '，及增删小队成员' : ''}`
    : `查看当前配置、管理知识库文档、内置能力、定时任务、记忆、云电脑与用量${target.kind === 'group' ? '，及增删小队成员' : ''}`;

  if (digest.phase === 'shaping') {
    return [
      {
        id: 'setup.send',
        label: '继续设置',
        description: '继续通过对话补充工作职责、规则或让它学习新技能',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: { kind: 'text', prompt: '请输入要补充的工作职责或规则', allowFiles: true },
      },
      {
        id: 'capability.menu',
        label: capabilityLabel,
        description: capabilityDesc,
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: { kind: 'none' },
      },
      {
        id: 'trial.start',
        label: '在对话中使用',
        description: '提前切到独立对话试聊体验，不会改动当前设定',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: { kind: 'none' },
      },
    ];
  }

  return [
    {
      id: 'setup.send',
      label: '继续设置',
      description: '继续通过对话调整规则、补充细节或让它学习新技能',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: { kind: 'text', prompt: '请输入要告诉它的设定要求或修改意见', allowFiles: true },
    },
    {
      id: 'trial.start',
      label: '在对话中使用',
      description: '切到真实使用者视角直接派活测试与使用，不会改动当前设定',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'template.publish',
      label: publishLabel,
      description: publishDesc,
      category: 'distribution',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'capability.menu',
      label: capabilityLabel,
      description: capabilityDesc,
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
  ];
}
