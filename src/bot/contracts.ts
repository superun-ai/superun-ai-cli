/** 智能体工厂统一流程协议类型契约（终端 TTY 与结构化 step 调用共用）。 */
import type { BotConversationMode } from '../transport/bot-gateway-client.js';

export type BotActionId =
  | 'factory.home'
  | 'target.list'
  | 'target.create'
  | 'target.open'
  | 'target.archive'
  | 'setup.send'
  | 'trial.send'
  | 'trial.start'
  | 'trial.reset'
  | 'setup.switch'
  | 'question.answer'
  | 'connector.authorize'
  | 'connector.confirm'
  | 'turn.wait'
  | 'turn.stop'
  | 'capability.menu'
  | 'config.patch'
  | 'group.members'
  | 'kb.upload_and_bind'
  | 'kb.list'
  | 'kb.unbind'
  | 'routine.save'
  | 'routine.list'
  | 'routine.toggle'
  | 'routine.delete'
  | 'skill.upload'
  | 'skill.download'
  | 'skill.inspect'
  | 'memory.list'
  | 'memory.delete'
  | 'memory.undo'
  | 'template.publish'
  | 'desktop.inspect'
  | 'files.list'
  | 'files.download'
  | 'usage.query';

export type BotActionInput = {
  /** 题卡或本地选项修订号（防止列表顺序变化或回答已过期旧题） */
  revision?: string;
  /** 单题简写：选中的稳定 optionId 列表（如 ["opt_0"]、["private"]） */
  selected?: string[];
  /** 多题组合卡：按题号提交各题选中的 optionId 或自由补充文本 */
  answers?: Array<{
    questionIndex: number;
    selectedOptionIds?: string[];
    otherText?: string;
  }>;
  /** 是否显式跳过当前题卡 */
  skip?: boolean;
  /** 对话消息正文或自由补充文本 */
  text?: string;
  /** 附带或上传的本地文件路径列表 */
  files?: string[];
  /** 小队模式下可选指定直聊某个成员智能体 */
  toBotId?: string;
  /** 各动作的结构化业务参数 */
  params?: Record<string, unknown>;
};

export type BotActionRequest = {
  flowId?: string;
  targetId?: string;
  mode?: BotConversationMode;
  action: BotActionId;
  input?: BotActionInput;
  waitTimeoutSeconds?: number;
};

export type ActionChoiceOption = {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
};

export type ActionInputSpec =
  | { kind: 'none' }
  | {
      kind: 'choice';
      prompt: string;
      revision: string;
      multiSelect: boolean;
      allowOther: boolean;
      allowSkip?: boolean;
      options: ActionChoiceOption[];
    }
  | {
      kind: 'multiQuestion';
      revision: string;
      allowSkip: boolean;
      questions: Array<{
        questionIndex: number;
        prompt: string;
        multiSelect: boolean;
        allowOther: boolean;
        options: ActionChoiceOption[];
      }>;
    }
  | {
      kind: 'text';
      prompt: string;
      placeholder?: string;
      allowFiles?: boolean;
    }
  | {
      kind: 'oauth';
      connectorKey: string;
      authorizationUrl?: string;
      cardId: string;
      actionId?: string;
      expiresAt?: string;
    };

export type ExecutableBotAction = {
  id: BotActionId;
  label: string;
  description?: string;
  category: 'primary' | 'suggestion' | 'capability' | 'distribution' | 'recovery';
  requiresUserDecision: boolean;
  presetInput?: Partial<BotActionInput>;
  inputSpec: ActionInputSpec;
};

export type WorkbenchDigest = {
  phase: 'shaping' | 'ready';
  phaseLabel: string;
  backgroundTaskRunning: boolean;
  activeMembers?: Array<{ botId: string; name: string; status: string }>;
  slots: {
    profile: {
      description?: string;
      hasDescription: boolean;
      hasInstructions: boolean;
      instructionsLength: number;
      modelId?: string;
      availableModels: string[];
      members?: Array<{ botId: string; name: string; description?: string; running?: boolean }>;
    };
    abilities: {
      enabledPlugins: Array<{ key: string; label: string }>;
      availablePlugins: Array<{ key: string; label: string }>;
      customSkills: Array<{ key: string; name: string; enabled: boolean; fileCount: number }>;
      cloudComputer: { enabled: boolean };
    };
    automationAndMemory: {
      routines: Array<{
        key: string;
        routineId?: string;
        name: string;
        enabled: boolean;
        triggerType: string;
        scheduleSummary: string;
      }>;
      sharedMemoryEnabled: boolean;
      personalMemoryEnabled: boolean;
    };
    knowledge: {
      boundLibraryIds: string[];
    };
    distribution: {
      linkedTemplate?: {
        templateId: string;
        templateKind?: 'STANDARD' | 'GROUP';
        publishedRevision?: number;
        openToOthers?: boolean;
      };
    };
  };
};

export type BotConfigDiff = {
  previousVersion: number;
  currentVersion: number;
  changes: string[];
  warnings: string[];
};

export type BotReceiptMessage = {
  id: string;
  source: 'superun_bot_setup' | 'superun_bot_trial' | 'system_notice';
  role: 'user' | 'assistant' | 'peer_notice' | 'memory_notice';
  senderBotId?: string;
  senderName?: string;
  toBotId?: string;
  toBotName?: string;
  text: string;
  memoryCard?: {
    cardId: string;
    operation: 'created' | 'updated';
    text: string;
    canUndo: boolean;
  };
};

export type BotDeliverable = {
  fileId: string;
  name?: string;
  mediaType?: string;
  source: 'superun_cloud_sandbox';
  downloadAction: 'files.download';
};

export type BotVerificationOutcome =
  | 'MESSAGE_REPLIED'
  | 'CONFIG_SAVED'
  | 'MEMBERS_UPDATED'
  | 'ROUTINE_VERIFIED'
  | 'KB_BOUND_AND_INDEXING'
  | 'SKILL_SAVED'
  | 'MEMORY_UPDATED'
  | 'TEMPLATE_PUBLISHED'
  | 'AUTH_CONNECTED'
  | 'CONNECTOR_PENDING'
  | 'TRIAL_RESET'
  | 'ARCHIVED_CHANGED'
  | 'QUERY_RESULT';

export type FlowState = 'RUNNING' | 'WAITING_INPUT' | 'WAITING_AUTH' | 'COMPLETED' | 'FAILED' | 'UNKNOWN';

export type InstanceSyncHint =
  | {
      action: 'NONE';
      reason:
        | 'UNCHANGED'
        | 'NOT_ELIGIBLE'
        | 'HOST_UNSUPPORTED'
        | 'LOCAL_CONFLICT'
        | 'MCP_NOT_ENABLED_ON_OPEN'
        | 'EVALUATION_FAILED';
      skillId?: string;
      errorCode?: string;
      message?: string;
    }
  | {
      action: 'SYNC_REQUIRED';
      operation: 'INSTALL' | 'UPDATE';
      syncToken: string;
      deliveryKind: 'directory' | 'export_zip';
      explicitInstall: boolean;
      targetBinding: {
        botId: string;
        mcpPath: string;
      };
      profile: {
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
    };

export type BotFlowReceipt = {
  flowId: string;
  target: {
    endpoint: string;
    workspaceId?: string | null;
    kind: 'factory' | 'bot' | 'group';
    id?: string;
    name?: string;
    leaderBotId?: string;
    mode?: BotConversationMode;
    conversationId?: string;
    workspaceUrl?: string;
  };
  state: FlowState;
  summary: string;
  /** 面向接入宿主 Agent（专家团）的展示、阻塞等待与必显引导指令。 */
  instruction?: string;
  /** 完成态面向用户直接展示的精简引导（3~4 项主干出口，阻断态不返回）。 */
  guidance?: {
    heading: string;
    markdown: string;
    options: Array<{
      index: number;
      action: BotActionId;
      label: string;
      description?: string;
    }>;
  };
  digest?: WorkbenchDigest;
  messages: BotReceiptMessage[];
  /** 设定模式下服务端下发的推荐快捷方向（最多 2 条，辅助展示，不占用主菜单槽位）。 */
  suggestions?: Array<{ label: string; action: 'send' | 'prefill' | 'upload'; text: string }>;
  deliverables?: BotDeliverable[];
  verification?: {
    outcome: BotVerificationOutcome;
    configDiff?: BotConfigDiff;
    evidence?: Record<string, unknown>;
  };
  /** 传入 --host-entry 时返回的当前客户端专属实例 Skill 同步指引。 */
  instanceSync?: InstanceSyncHint;
  actions: ExecutableBotAction[];
  error?: {
    code: string;
    message: string;
    writeOutcomeDeterministic: boolean;
    retryable?: boolean;
  };
};
