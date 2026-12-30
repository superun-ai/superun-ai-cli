/** 面向终端、Agent 和 MCP 调用方的稳定输出协议。@author xiuyu.yi */
import type { SecurityReviewResult } from './security-review.js';
import type { ExecutionActivity } from '../conversation/execution-activity.js';
export type CreationState =
  | 'ACCEPTED'
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'NEEDS_INPUT'
  | 'NEEDS_SELECTION'
  | 'COMPLETED'
  | 'FAILED'
  | 'INTERRUPTED'
  | 'CANCELLED';
export type InteractionKind =
  | 'PRD_CLARIFICATION'
  | 'ASK_USER_TOOL'
  | 'ASK_USER_MESSAGE'
  | 'ASK_USER_FORM'
  | 'SECRET_INPUT'
  | 'PLUGIN_SECRET_INPUT'
  | 'PLUGIN_ACTION'
  | 'DDL_CONFIRMATION'
  | 'STYLE_SELECTION'
  | 'ENTER_IDEATION'
  | 'APPROVE_ARCHITECTURE_PLAN'
  | 'SELECT_FEATURES'
  | 'START_EXECUTION'
  | 'MANAGED_AGENT_WIZARD'
  | 'UNSUPPORTED';
export type Question = {
  id: string;
  question: string;
  header?: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: Array<{ index: number; label: string; description?: string; preview?: string }>;
  recommendedIndices?: Array<number>;
};
export type Interaction = {
  /** 宿主可直接渲染的完整分页，默认每页最多四个选项，包含本页都不选。 */
  presentation?: ReturnType<typeof import('../interactions/question-pages.js').questionPages>;
  page?: { id: string; revision: string; index?: number; total?: number; title: string };
  supported?: boolean;
  interactionId: string;
  kind: InteractionKind;
  source: { roundId: string; messageId: string; contentId: string; variant: string; toolId?: string };
  questions: Array<Question>;
  actions: Array<string>;
  answerSchema: Record<string, unknown>;
  details?: Record<string, unknown>;
};
export type Choice = {
  choiceId: string;
  messageId?: string;
  tokenFree?: boolean;
  consumedCreditStr?: string;
  batchVersion?: number;
  index: number;
  preReplyMessageId: string;
  replyMessageId: string;
  lastReplyMessageId?: string;
  status: 'running' | 'success' | 'failed';
  previewUrl?: string;
  updateTimestamp?: number;
  errorType?: string;
  selected?: boolean;
};
export type NextAction = {
  action: string;
  /** 调用方依据本次真实报告判断；条件不满足时不展示、不执行。 */
  when?: string;
  instruction: string;
  requiresUserInput: boolean;
  /** 完整命令的参数数组；仅提供引导，不会自动执行。 */
  command: Array<string>;
  url?: string;
  interactionId?: string;
  choiceId?: string;
  /** 回复的固定字段，用户数据仍需按对应交互的 answerSchema 补齐。 */
  input?: { action: string; pageRevision?: string };
};
export type DemoPreview = {
  snapshotId: string;
  messageId: string;
  url: string;
  viewed: boolean;
};
/** 从对应环境的路由源码解析的全部端入口；链接存在不代表功能或公开访问已验证。 */
export type ProjectRouting = {
  status: 'ready' | 'fallback' | 'unavailable';
  sourceFile?: string;
  hasMultipleSides: boolean;
  defaultSide?: string;
  groups: Array<{
    side: string;
    label: string;
    basePath: string;
    entryPath: string;
    entryUrl?: string;
    shareUrl?: string;
    routes: Array<{ name: string; path: string; url?: string }>;
  }>;
  warnings: Array<string>;
};
export type DevelopmentProgress = {
  stage:
    | 'READY'
    | 'PLANNING'
    | 'PLAN_REVIEW'
    | 'FEATURE_SELECTION'
    | 'EXECUTION_REVIEW'
    | 'DEVELOPING'
    | 'COMPLETED';
  started: boolean;
  planApproved: boolean;
  /** 研发主线的稳定预览地址，随主线构建结果更新。 */
  previewUrl?: string;
  routing?: ProjectRouting;
};
export type TaskProgressStatus =
  | 'submitted'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'needs_input'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'unknown';
export type TaskProgressItem = {
  id: string;
  kind: 'feature' | 'message' | 'consult' | 'subtask' | 'style' | 'other-member' | 'request' | 'security';
  title: string;
  status: TaskProgressStatus;
  detail?: string;
  activity?: { readCount?: number; editCount?: number; deployCount?: number; toolCount?: number };
  messageId?: string;
  roundId?: string;
  agentId?: string;
  featureId?: number;
  /** 与 Glow 同源的功能步骤，保留服务端顺序和状态。 */
  steps?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  stepProgress?: { completed: number; total: number };
};
export type TaskProgressSnapshot = {
  /** 同一项目始终更新同一张卡片。 */
  id: string;
  revision: string;
  activeCount: number;
  tasks: Array<TaskProgressItem>;
  /** 可直接展示的 Markdown 进度卡，不包含估算百分比。 */
  markdown: string;
  /** 进度来源是否完整读取，不代表任务是否完成。 */
  complete: boolean;
  warnings: Array<string>;
  changed?: boolean;
};
/** 审查或测试的结果来源；正文保留服务端实际结论，CLI 不推断问题数量。 */
export type CheckContext<T extends 'test' | 'review'> = {
  phase: T | 'repair';
  sourceMessageId: string;
  reportMessages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>;
  previousSourceMessageId?: string;
  previousReportMessages?: Array<{ id: string; role: 'user' | 'assistant'; text: string }>;
  error?: string;
};

export type SiteCloneQuotaEstimate =
  | { status: 'unknown'; quotaKey: 'site_clone_weekly' }
  | {
      status: 'available';
      quotaKey: 'site_clone_weekly';
      scope: 'user';
      limit: number;
      used: number;
      remaining: number;
      expectedCharge: 'free' | 'paid';
    };
export type SiteCloneProgress = {
  phase:
    | 'READING'
    | 'HANDOFF'
    | 'QUEUED'
    | 'GENERATING'
    | 'NEEDS_INPUT'
    | 'PREVIEW_READY'
    | 'FAILED'
    | 'INTERRUPTED'
    | 'EDITING'
    | 'DEVELOPING';
  projectUrl: string;
  previewUrl?: string;
  resultId?: string;
  result?: Choice;
  /** 搬家列表的原始投影状态。面向用户的当前阶段使用 phase。 */
  status?: number;
  branchAnchor?: string;
  startedAt?: number;
  remainingMinutes?: number;
  estimate?: { basis: 'display_estimate'; totalMinutes: number; remainingMinutes: number; overdue: boolean };
  errorType?: string;
  retryChoiceId?: string;
  retryMessageId?: string;
  weeklyFreeDecision?: 'claimed' | 'not_claimed' | 'unknown';
};
export type SiteCloneCursor = {
  version: 1;
  sessionId: string;
  endpoint: string;
  accountScope: string;
  taskAnchor: string;
  reminderStartedAt: number;
  cloneSequence: number;
  generalSequence: number;
  handoff?: { messageId: string; observedAt: number };
  requiredMessageId?: string;
  submittedInteractionId?: string;
  displayedMessages: Array<{ id: string; revision: string }>;
};

export type CreationResult = {
  /** 仅表示需要继续只读确认，不能据此要求用户去网页操作。 */
  stateConfirmation?: { reason: 'WAITING_WITHOUT_INTERACTION'; notice: string };
  siteClone?: SiteCloneProgress;
  siteCloneEditing?: boolean;
  state: CreationState;
  sessionId: string;
  projectUrl?: string;
  messageId?: string;
  replyMessageId?: string;
  topic?: string;
  /** 自动测试及其后续修复的上下文；不以会话完成推断测试通过。 */
  autoTest?: CheckContext<'test'>;
  codeReview?: CheckContext<'review'>;
  /** 本次安全扫描的完整生命周期；不以任意单条聊天消息结束判定完成。 */
  securityReview?: SecurityReviewResult;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>;
  progress: Array<{ id: string; text: string; status?: string }>;
  taskProgress?: TaskProgressSnapshot;
  /** 执行过程事实快照；对外正文复用 messages 与 conversation_message，不参与业务状态判断。 */
  executionActivity?: ExecutionActivity;
  /** 整轮完成后附加 Glow 同源的工具调用次数，原始完成说明及后续引导保持不变。 */
  toolUsage?: { toolCount?: number; complete: boolean; markdown: string };
  interactions: Array<Interaction>;
  choices?: Array<Choice>;
  /** 当前等待的批次与同轮全部方案分开，追加不会隐藏旧方案。 */
  styleGeneration?: { choiceIds: Array<string>; phase: 'initial' | 'append' | 'retry'; notice?: string };
  /** 用户选定风格后，静默完成演示、规划及确认，直到返回开发功能清单。 */
  stylePlanning?: { choiceId: string };
  demo?: DemoPreview;
  development?: DevelopmentProgress;
  cursor?: {
    messageId?: string;
    etag?: string;
    branchAnchor?: string;
    progressRevision?: string;
    siteClone?: SiteCloneCursor;
  };
  attachments?: Array<Record<string, unknown>>;
  waitTimedOut?: boolean;
  nextActions?: Array<NextAction>;
};
