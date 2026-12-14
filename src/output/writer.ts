import { questionPages, nextActionPages } from '../interactions/question-pages.js';
/** stdout 单结果输出，敏感值统一脱敏。@author xiuyu.yi */
import { SCHEMA_VERSION } from '../config/constants.js';
import type { CreationResult, SiteCloneProgress, SiteCloneQuotaEstimate } from '../contracts/cli-output.js';
import { CliError, EXIT_CODES } from './exit-codes.js';
import { TaskReminder } from './task-reminder.js';
import type { TaskReminderMessage } from './task-reminder.js';
import { creditFailureDetails } from '../conversation/insufficient-credits.js';
import {
  executionHash,
  executionMessages,
  withExecutionMessages,
} from '../conversation/execution-activity.js';

const SENSITIVE_KEY =
  /^(?:pat|token|access[-_]?token|private[-_]?token|gatewayToken|authorization|password|secret|secrets|secretValues|apiKey|api_key|rowKey|authToken)$/i;

export class OutputWriter {
  private written = false;
  private readonly secrets = new Set<string>();
  private readonly shownMessages = new Map<string, string>();
  private disposed = false;
  private readonly taskReminder = new TaskReminder((data) => this.reminder(data));

  cloneQuota(estimate: SiteCloneQuotaEstimate): void {
    if (this.written || this.disposed) return;
    const message =
      estimate.status === 'unknown'
        ? '暂时无法核对本周免费网站搬家次数，实际是否享受免费资格以提交后的项目回执为准。'
        : estimate.remaining > 0
          ? `本周免费网站搬家已使用 ${estimate.used}/${estimate.limit} 次，还剩 ${estimate.remaining} 次。本次首轮搬家预计可用免费额度，实际以服务端领取结果为准。后续样式编辑和研发按平台规则计费。`
          : `本周 ${estimate.limit} 次免费额度已用完，当前剩余 0 次。本次预计按算力计费，实际以服务端及账单为准。`;
    this.stderr(
      this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'clone_quota',
        data: { ...estimate, message },
        instruction: '立即展示 data.message。额度未知时保持未知，创建后读取项目免费资格及账单。',
      }) + '\n',
    );
  }

  /** 搬家提醒与通用站点提醒分别展示。 */
  cloneReminder(
    data: TaskReminderMessage & {
      sessionId: string;
      phase: SiteCloneProgress['phase'];
      projectUrl: string;
      remainingMinutes?: number;
    },
  ): void {
    if (this.written || this.disposed) return;
    this.stderr(
      this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'site_clone_reminder',
        data,
        instruction: '展示当前提醒和项目链接，按 id 去重，继续读取原任务。',
      }) + '\n',
    );
  }

  cloneMessages(sessionId: string, messages: CreationResult['messages']): void {
    if (!messages.length || this.written || this.disposed) return;
    this.stderr(
      this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'conversation_message',
        data: { sessionId, messages },
        instruction: '展示本轮网站搬家的实际消息，同一消息 ID 更新正文。',
      }) + '\n',
    );
  }

  botProgress(data: {
    targetId: string;
    conversationId?: string;
    mode: string;
    sessionStatus: string;
    subagentStatus: string;
    backgroundTaskRunning: boolean;
    messages: Array<{ id: string; role: string; text: string }>;
    toolActivities?: string[];
  }): void {
    if (this.written || this.disposed) return;
    const fresh = data.messages.filter((m) => {
      if (m.role !== 'assistant' || !m.text.trim()) return false;
      const key = `bot:${data.targetId}:${m.id}`;
      if (this.shownMessages.get(key) === m.text) return false;
      this.shownMessages.set(key, m.text);
      return true;
    });
    const toolKey = `bot-tools:${data.targetId}:${data.conversationId ?? ''}`;
    const toolJoined = (data.toolActivities ?? []).join(' | ');
    const freshTools =
      toolJoined && this.shownMessages.get(toolKey) !== toolJoined ? data.toolActivities : undefined;
    if (toolJoined) this.shownMessages.set(toolKey, toolJoined);
    const bgKey = `bot-bg:${data.targetId}:${data.conversationId ?? ''}`;
    const bgFlag = data.backgroundTaskRunning ? 'running' : 'idle';
    const bgChanged = data.backgroundTaskRunning && this.shownMessages.get(bgKey) !== bgFlag;
    this.shownMessages.set(bgKey, bgFlag);
    if (!fresh.length && !freshTools?.length && !bgChanged) return;
    this.stderr(
      this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'bot_conversation_progress',
        data: {
          ...data,
          messages: fresh,
          ...(freshTools?.length ? { toolActivities: freshTools } : {}),
          ...(data.backgroundTaskRunning ? { hint: '有个事正在后台处理，你可以继续说' } : {}),
        },
        instruction:
          '原样展示 data.messages 中新收到的智能体过程回复及 toolActivities 工具进度；若 backgroundTaskRunning 为 true 表示后台子任务仍在处理。当前命令正在自动重连续等直至整轮彻底完成或出现提问卡，请继续等待当前进程结束，不要重复提交相同消息。',
      }) + '\n',
    );
  }

  reminder(data: TaskReminderMessage): void {
    if (this.written || this.disposed) return;
    this.stderr(
      `${this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'task_reminder',
        data,
        instruction:
          '立即原样展示 data.message，将 superun.ai 链接到 data.url。同一 data.id 不重复展示；不同 ID 是每隔 5 分钟的再次提醒，文案相同也要展示。继续等待当前任务，不结束等待、不重新提交任务。',
      })}\n`,
    );
  }

  constructor(
    private readonly stdout: (text: string) => void = (text) => process.stdout.write(text),
    private readonly stderr: (text: string) => void = (text) => process.stderr.write(text),
  ) {}

  registerSecret(secret: string): void {
    if (secret) this.secrets.add(secret);
  }

  redact(text: string): string {
    let safe = text
      .replace(/sup_pat_[A-Za-z0-9_-]+/g, '[已隐藏]')
      .replace(/bot_ik_[A-Za-z0-9_-]+/g, '[已隐藏]');
    for (const secret of this.secrets) safe = safe.split(secret).join('[已隐藏]');
    return safe;
  }

  log(text: string): void {
    this.stderr(`${this.redact(text)}\n`);
  }

  dispose(): void {
    this.disposed = true;
    this.taskReminder.stop();
  }

  stopTaskReminder(): void {
    this.taskReminder.stop();
  }

  startTaskReminder(): void {
    if (!this.written && !this.disposed) this.taskReminder.start();
  }

  /** 新过程复用原消息事件，避免依赖进度卡的变化及包装脚本的过滤规则。 */
  execution(data: Pick<CreationResult, 'sessionId' | 'executionActivity'>, shown = this.shownMessages): void {
    const messages = executionMessages(data.executionActivity).filter((message) => {
      const revision = executionHash(message.text);
      if (shown.get(message.id) === revision) return false;
      shown.set(message.id, revision);
      return true;
    });
    if (!messages.length || this.disposed) return;
    this.stderr(
      `${this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'conversation_message',
        data: { sessionId: data.sessionId, messages },
        instruction:
          '展示这些执行过程消息及本组工具次数；同一消息 ID 更新正文，不重复追加。继续等待原进程，过程消息不表示整体完成，不触发后置菜单，不重复提交任务。',
      })}\n`,
    );
  }

  /** stderr 输出过程事件，stdout 仍只输出一次最终结果。 */
  progress(
    data: Pick<CreationResult, 'sessionId' | 'messageId' | 'taskProgress'> &
      Partial<Pick<CreationResult, 'autoTest' | 'codeReview' | 'securityReview' | 'messages'>>,
  ): void {
    const checkName = data.codeReview ? '代码审查' : data.autoTest ? '自动测试' : undefined;
    if (checkName) {
      const messages =
        data.messages?.filter((message) => {
          if (message.role !== 'assistant' || !message.text.trim()) return false;
          const key = `${data.sessionId}:${message.id}`;
          if (this.shownMessages.get(key) === message.text) return false;
          this.shownMessages.set(key, message.text);
          return true;
        }) ?? [];
      if (messages.length)
        this.stderr(
          `${this.serialize({
            schemaVersion: SCHEMA_VERSION,
            event: 'conversation_message',
            data: { sessionId: data.sessionId, messageId: data.messageId, messages },
            instruction: `及时展示这些${checkName}或修复的实际对话消息，保留发现的问题与修复前告知；同一消息 id 更新正文，不重复追加。该事件只是过程，继续等待当前命令，不表示${checkName}或修复已全部完成，不展示继续创作或上线运营菜单。`,
          })}\n`,
        );
    }
    if (!data.taskProgress) return;
    if (data.securityReview && data.taskProgress.changed === false) return;
    this.stderr(
      `${this.serialize({
        schemaVersion: SCHEMA_VERSION,
        event: 'task_progress',
        data: {
          sessionId: data.sessionId,
          messageId: data.messageId,
          taskProgress: data.taskProgress,
          ...(data.securityReview ? { securityReview: data.securityReview } : {}),
        },
        instruction: data.securityReview
          ? '展示本次安全扫描的 taskProgress.markdown，按同一 id 更新检查列表和阶段状态，不展示历史扫描或内部修复指令。评估和修复自动推进，无需用户确认。继续等待本次报告，不把检查完成或单条消息结束当作整个流程结束，不重复启动任务。'
          : checkName
            ? `展示 data.taskProgress.markdown 中实际任务进度，不把功能步骤数当作${checkName}的问题数或通过数。及时展示 conversation_message 中发现的问题和修复说明。继续等待当前命令的最终结果，不重复提交任务、不展示操作菜单。`
            : '每次查询都展示 data.taskProgress.markdown 中当前开发中的功能及步骤，即使 changed 为 false 也展示；不要从历史消息补回已完成的功能或旧步骤。支持原位更新时按卡片 id 更新，否则每次展示当前快照。执行过程和工具次数由 conversation_message 单独展示，不往功能卡重复追加。这是过程更新，继续等待当前命令的最终结果，不代表整个任务结束，不重复提交任务。',
      })}\n`,
    );
  }

  write(data: unknown): void {
    const original = data as CreationResult | undefined;
    const result =
      original && Array.isArray(original.interactions)
        ? {
            ...original,
            interactions: original.interactions.map((interaction) => ({
              ...interaction,
              ...(interaction.questions.length || interaction.kind === 'SELECT_FEATURES'
                ? { presentation: questionPages(interaction, 4) }
                : {}),
            })),
          }
        : original;
    const actionPresentation =
      result && Array.isArray(result.nextActions) ? nextActionPages(result.nextActions) : undefined;
    if (actionPresentation && result) Object.assign(result, { nextActionsPresentation: actionPresentation });
    this.emit({
      schemaVersion: SCHEMA_VERSION,
      ok: true,
      data:
        result?.executionActivity && Array.isArray(result.messages) ? withExecutionMessages(result) : result,
    });
  }

  fail(error: unknown): number {
    const failure =
      error instanceof CliError
        ? error
        : new CliError('PROTOCOL_ERROR', '命令执行失败，请检查网络与接口契约');
    this.emit({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      error: {
        ...failure.details,
        ...creditFailureDetails(failure.details),
        code: failure.code,
        message: failure.message,
      },
    });
    return EXIT_CODES[failure.code];
  }

  private emit(value: unknown): void {
    if (this.written) return;
    this.dispose();
    this.written = true;
    this.stdout(`${this.serialize(value)}\n`);
  }

  private serialize(value: unknown): string {
    const serialized = JSON.stringify(value, (key, item: unknown) =>
      SENSITIVE_KEY.test(key) ? undefined : typeof item === 'string' ? this.redact(item) : item,
    );
    return this.redact(serialized);
  }
}
