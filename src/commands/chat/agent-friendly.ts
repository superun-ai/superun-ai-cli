/** Agent 友好：同源 chat 准备/更新能力，按发布状态区分线上版与演示版并交付统一接入原文。@author xiuyu.yi */
import { Option, type Command } from 'commander';
import type { CommandContext } from '../shared.js';
import { runtime, businessWrite, withWait, waitOptions } from '../shared.js';
import { enabled as flagEnabled, object, text } from '../../contracts/value.js';
import {
  AgentFriendlyApi,
  parseAcceptedManagedSetup,
  type AgentFriendlyEnvironment,
  type ManagedAcceptedSetup,
} from '../../api/agent-friendly-api.js';
import { AutoModeApi } from '../../api/auto-mode-api.js';
import { buildProjectUrl } from '../../config/runtime-config.js';
import { agentFriendlyChat, type AgentFriendlyMethod } from '../../conversation/agent-friendly-prompts.js';
import {
  agentFriendlyGuidance,
  agentFriendlyNotReady,
  inspectExpectedRound,
  isAgentFriendlyRound,
  projectAgentFriendlyGeneration,
  readyAgentFriendly,
} from '../../conversation/agent-friendly.js';
import { SessionWaiter } from '../../conversation/session-waiter.js';
import { CliError } from '../../output/exit-codes.js';

export function registerAgentFriendly(chat: Command, context: CommandContext): void {
  withWait(
    chat
      .command('agent-friendly <sessionId>')
      .description('准备或更新 Agent 友好能力，按发布状态交付线上版或演示版接入指令'),
  )
    .addOption(
      new Option('--env <environment>', '显式获取正式线上版或演示版接入指令，不触发生成').choices([
        'production',
        'debug',
      ]),
    )
    .option('--update', '重新生成或更新当前项目的 Agent 友好能力')
    .addOption(
      new Option('--method <method>', '已废弃兼容参数：当前已合并为统一自适应接入指令').choices([
        'skill',
        'connector',
      ]),
    )
    .option('--status', '只查询或等待已有接入任务，不触发生成或自动工具回复')
    .option('--message-id <messageId>', '跟进已提交的接入生成或更新消息')
    .action(async (sessionId: string, _options: unknown, command: Command) => {
      const service = await runtime(context, command);
      const options = object(command.opts());
      const requestedEnv = options.env as AgentFriendlyEnvironment | undefined;
      const legacyMethod = options.method as AgentFriendlyMethod | undefined;
      const forceUpdate = options.update === true;
      let messageId = text(options.messageId);
      const explicitMessageId = messageId;
      if (messageId && !options.status)
        throw new CliError('INVALID_ARGUMENT', '指定消息时须使用 --status，避免重新发起生成');
      if (forceUpdate && (options.status || requestedEnv || legacyMethod || messageId))
        throw new CliError(
          'INVALID_ARGUMENT',
          '--update 不能与 --status、--env、--method 或 --message-id 同时使用',
        );

      const api = new AgentFriendlyApi(service.client);
      const autoModeApi = new AutoModeApi(service.client);
      const view = await service.load(sessionId);

      // 并发且互不连带地读取技能状态与全托管状态；中断异常一律透传。
      const [skillResult, managed] = await Promise.all([
        api.enabled(sessionId).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => {
            if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
            return { ok: false as const, error };
          },
        ),
        autoModeApi.tryStatus(sessionId, view.extra),
      ]);

      // 全托管未解锁态：结合 extra 兜底，避免状态查询异常时误放行写消息。
      const extraAutoModeLocked =
        (view.extra.autoMode === 1 || view.extra.autoMode === '1') && !flagEnabled(view.extra.autoModeExited);
      const managedLocked = managed
        ? managed.autoMode === 1 && !managed.completionVerified
        : extraAutoModeLocked;
      const managedRunId = managed?.runId ?? text(view.extra.autoModeRunId) ?? undefined;
      // 仅未解锁的完成态（MANAGED_DONE）用自动发布回执补偿同步延迟；解锁后一律以实时 publicStatus 为准。
      const canUseManagedPublishedFallback = Boolean(managedLocked && managed?.status === 'DONE');

      // 只要存在托管 runId（无论未解锁还是已解锁接手），均支持读取验收留存资料。
      const [keptMaterial, publishedWebsite] = await Promise.all([
        managedRunId
          ? autoModeApi.agentFriendlyMaterial(sessionId, managedRunId, { timeoutMs: 5000 }).catch((error) => {
              if (error instanceof CliError && error.code === 'INTERRUPTED') throw error;
              return null;
            })
          : Promise.resolve(null),
        canUseManagedPublishedFallback
          ? autoModeApi.publishedPreview(sessionId, { timeoutMs: 3000 })
          : Promise.resolve(''),
      ]);

      const validKeptSetup: ManagedAcceptedSetup | undefined = parseAcceptedManagedSetup(keptMaterial);
      const skillEnabled = skillResult.ok ? skillResult.value : false;
      const skillReadFailed = !skillResult.ok;

      // 明确区分未解锁全托管与已解锁/普通项目的交付来源：
      // - 未解锁全托管：仅认完整校验通过的验收留存资料，绝不凭未验收的 skillEnabled 放行；
      // - 已解锁/普通项目：优先当前实时技能与 .env；当前未开启但存在有效留存资料时用留存资料只读交付。
      const useKeptSetup = managedLocked ? Boolean(validKeptSetup) : !skillEnabled && Boolean(validKeptSetup);
      const effectiveKeptSetup = useKeptSetup ? validKeptSetup : undefined;
      const canDeliver = managedLocked ? Boolean(validKeptSetup) : skillEnabled || Boolean(validKeptSetup);

      const busy =
        [0, 1, 2, 4, 10].includes(view.session.status) ||
        (await service.taskProgress.hasPendingSubagentWork(sessionId));
      const ownsTask = isAgentFriendlyRound(view);
      const isReadOnlyIntent = Boolean(options.status || requestedEnv || legacyMethod);
      const guidanceOptions = { requestedEnv, messageId: explicitMessageId };
      const readyOptions = {
        requestedEnv,
        managedLocked,
        keptSetup: effectiveKeptSetup,
        hasPublishedWebsite: Boolean(publishedWebsite),
      };

      // 未解锁全托管且无有效验收留存资料时，无论是否运行中都统一返回 NOT_READY（--update 走下方明确解锁报错）。
      if (managedLocked && !validKeptSetup && !forceUpdate) {
        context.output.write(
          agentFriendlyGuidance(
            service,
            agentFriendlyNotReady(
              sessionId,
              '当前全托管项目尚未生成或未通过验收的 Agent 友好资料；请等待托管完成，或先到项目详情页解锁后再开启 Agent 友好。',
            ),
            guidanceOptions,
          ),
        );
        return;
      }

      // 指定了 --message-id 时禁止走无条件快速交付，必须核对目标轮次真实状态。
      if (explicitMessageId) {
        const expectedStatus = await inspectExpectedRound(service, view, explicitMessageId);
        if (expectedStatus === 'failed') {
          context.output.write(
            agentFriendlyGuidance(
              service,
              agentFriendlyNotReady(
                sessionId,
                '本次 Agent 友好准备或更新任务执行失败或已中断，未交付旧版接入指令；请查看会话原因后重试。',
              ),
              guidanceOptions,
            ),
          );
          return;
        }
        if (expectedStatus === 'completed' && !busy) {
          if (skillReadFailed && !validKeptSetup) throw skillResult.error;
          if (canDeliver) {
            context.output.write(await readyAgentFriendly(service, api, view, readyOptions));
            return;
          }
          context.output.write(
            agentFriendlyGuidance(
              service,
              agentFriendlyNotReady(
                sessionId,
                '目标任务已结束，但项目仍未开启 Agent 友好，请核对当前项目会话说明后重试。',
              ),
              guidanceOptions,
            ),
          );
          return;
        }
        if (expectedStatus === 'missing' && !busy && options.wait === false) {
          context.output.write(
            agentFriendlyGuidance(
              service,
              agentFriendlyNotReady(
                sessionId,
                '尚未在当前会话主线中观察到目标消息，请稍后继续执行状态查询确认结果。',
              ),
              guidanceOptions,
            ),
          );
          return;
        }
      } else if (!busy && canDeliver && !forceUpdate) {
        context.output.write(await readyAgentFriendly(service, api, view, readyOptions));
        return;
      }

      if (busy && !ownsTask && !explicitMessageId) {
        context.output.write(
          agentFriendlyGuidance(
            service,
            agentFriendlyNotReady(
              sessionId,
              '当前项目仍有其他任务或待回答问题，请先处理当前会话，再继续 Agent 友好接入。',
            ),
            guidanceOptions,
          ),
        );
        return;
      }
      if (!busy && !ownsTask && !canDeliver && isReadOnlyIntent && !explicitMessageId) {
        if (skillReadFailed) throw skillResult.error;
        context.output.write(
          agentFriendlyGuidance(
            service,
            agentFriendlyNotReady(
              sessionId,
              '当前项目尚未开启 Agent 友好，请先执行 agent-friendly 准备项目接入能力。',
            ),
            guidanceOptions,
          ),
        );
        return;
      }

      let submittedNewMessage = false;
      if (!busy && (forceUpdate || (!isReadOnlyIntent && !explicitMessageId))) {
        if (managedLocked) {
          throw new CliError(
            'INVALID_ARGUMENT',
            '当前项目仍处于全托管未解锁状态，请先前往项目详情页确认解锁，再开启或更新 Agent 友好。',
            { sessionId, projectUrl: buildProjectUrl(service.client.config.endpoint, sessionId) },
          );
        }
        // 技能状态查询失败且无有效留存资料时禁止自动发起生成，避免重复触发任务。
        if (skillReadFailed && !forceUpdate) throw skillResult.error;
        if (view.session.status !== 3)
          throw new CliError('INVALID_ARGUMENT', '请先处理当前任务或异常，再准备 Agent 友好接入能力', {
            sessionId,
          });
        const response = object(
          await businessWrite(context, service, sessionId, () =>
            service.command.chat(agentFriendlyChat(sessionId)),
          ),
        );
        messageId = text(response.messageId) ?? text(response.replyMessageId);
        if (!messageId)
          throw new CliError(
            'OUTCOME_UNKNOWN',
            '接入生成已提交但未取得消息标识，请查询当前会话，勿重复生成',
            { sessionId, retryable: false },
          );
        submittedNewMessage = true;
      }

      if (options.wait === false && (busy || submittedNewMessage)) {
        context.output.write(
          agentFriendlyGuidance(
            service,
            {
              state: 'RUNNING',
              sessionId,
              messageId,
              messages: [
                {
                  id: `${sessionId}:agent-friendly:generating`,
                  role: 'assistant',
                  text: forceUpdate
                    ? '正在更新项目的 AI 应用接入能力。'
                    : '正在为你的项目准备 AI 应用接入能力。',
                },
              ],
              interactions: [],
              progress: [],
              agentFriendly: { stage: 'GENERATING' },
            },
            { requestedEnv, messageId },
          ),
        );
        return;
      }

      const readOnlyWait = !submittedNewMessage;
      const waiter = new SessionWaiter({
        conversation: service.conversation,
        command: service.command,
        load: (id) => service.load(id),
        inspect: (value) =>
          projectAgentFriendlyGeneration(service, api, value, {
            expectedMessageId: messageId,
            readOnly: readOnlyWait,
            requestedEnv,
          }),
        onProgress: (result) => context.output.progress(result),
        signal: context.signal,
      });
      const result = await waiter.wait(sessionId, {
        ...waitOptions(command),
        messageId,
        // 新提交的生成/更新以及明确跟进 --message-id 时，须先观察到目标消息入流。
        requiredMessageId: submittedNewMessage || Boolean(explicitMessageId) ? messageId : undefined,
        allowAutoTools: !readOnlyWait,
      });
      if (object(result).waitTimedOut) {
        const preservedMessageId = messageId ?? result.messageId;
        context.output.write(
          agentFriendlyGuidance(
            service,
            {
              ...result,
              messageId: preservedMessageId,
              agentFriendly: { stage: 'GENERATING' },
            },
            { requestedEnv, messageId: preservedMessageId },
          ),
        );
        return;
      }
      const stage = text(object(object(result).agentFriendly).stage);
      if (stage === 'READY') {
        const latestView = await service.load(sessionId);
        // 未解锁全托管等待收尾时仍须核对有效验收留存资料，绝不无资料放行。
        if (managedLocked && !validKeptSetup) {
          context.output.write(
            agentFriendlyGuidance(
              service,
              agentFriendlyNotReady(
                sessionId,
                '当前全托管项目尚未通过 Agent 友好资料验收；请等待托管完成或先到项目详情页解锁后再试。',
              ),
              guidanceOptions,
            ),
          );
          return;
        }
        // 新提交生成/更新结束后使用最新项目实时状态（不再覆盖为旧留存快照）。
        context.output.write(
          await readyAgentFriendly(service, api, latestView, {
            requestedEnv,
            managedLocked,
            keptSetup: submittedNewMessage ? undefined : effectiveKeptSetup,
            hasPublishedWebsite: Boolean(publishedWebsite),
          }),
        );
      } else context.output.write(result);
    });
}
