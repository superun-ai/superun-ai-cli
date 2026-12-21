/** 发布按目标版本与更新时间跟踪结果。@author xiuyu.yi */
import { Option } from 'commander';
import type { Command } from 'commander';
import { list, object, text } from '../../contracts/value.js';
import type { JsonObject } from '../../contracts/value.js';
import { CliError } from '../../output/exit-codes.js';
import type { CommandContext } from '../shared.js';
import { runtime, withWait, waitOptions, pollOperation, businessWrite } from '../shared.js';
import { COMMAND_NAME } from '../../config/constants.js';
import type { CreationRuntime } from '../../runtime.js';
import type { NextAction } from '../../contracts/cli-output.js';
import { AGENT_FRIENDLY_DESCRIPTION } from '../../conversation/agent-friendly-prompts.js';
import { USER_CHOICE_INSTRUCTION } from '../../conversation/user-choice-guidance.js';
import { ADVANCED_DESIGNER_PROMPT } from './design.js';
import { preparePublish, assertPublishConfirmation } from '../../conversation/publish-preflight.js';
import { projectCheckPreflight } from '../../conversation/project-check-preflight.js';
import {
  missingPublishedRouting,
  readProjectRouting,
  routingInstruction,
} from '../../conversation/project-routing.js';

function versions(value: JsonObject): Array<JsonObject> {
  return [
    ...(value.unPublishedVersion ? [object(value.unPublishedVersion)] : []),
    ...list(value.publishedVersions).map(object),
  ];
}
function projectPublish(value: JsonObject, encryptedId?: string): JsonObject {
  return {
    targetRegion: value.targetRegion,
    deploymentNode: value.deploymentNode,
    publishUrl: value.publishUrl,
    versions: versions(value)
      .filter((item) => !encryptedId || item.encryptedId === encryptedId)
      .map((item) => ({
        encryptedId: item.encryptedId,
        updatedAt: item.updatedAt,
        deployStatus: item.deployStatus,
        errorMessage: item.errorMessage,
        deploymentSteps: item.deploymentSteps,
        changeLog: item.changeLog,
        changeLogSummary: item.changeLogSummary,
        websiteIntroduction: item.websiteIntroduction,
      })),
  };
}
function publishActions(
  service: CreationRuntime,
  sessionId: string,
  value: JsonObject,
  publicStatus?: number,
  encryptedId?: string,
  forLaunch = false,
  showCompletedGuidance = true,
): Array<NextAction> {
  const command = [
    COMMAND_NAME,
    '--endpoint',
    service.client.config.endpoint,
    '--locale',
    service.client.config.locale,
    'chat',
    'publish',
  ];
  const records = versions(value);
  const pending = records.find(
    (item) => (!encryptedId || item.encryptedId === encryptedId) && item.deployStatus === 2,
  );
  if (pending)
    return [
      {
        action: 'QUERY_PUBLISH',
        instruction: '发布正在进行，继续查询该版本结果，不要重复提交发布。',
        requiresUserInput: false,
        command: [
          ...command,
          'status',
          ...(forLaunch ? ['--for-launch'] : []),
          '--version-id',
          String(pending.encryptedId),
          sessionId,
        ],
      },
    ];
  const candidate = object(value.unPublishedVersion);
  const target = text(candidate.encryptedId);
  if (target && (!encryptedId || target === encryptedId) && candidate.deployStatus === 0)
    return [
      {
        action: 'PUBLISH_VERSION',
        instruction: forLaunch
          ? '用户已明确要求上线运营。原样展示目标版本的 changeLog 作为发布进度说明，与 Glow 发布卡片保持一致；不要改写、概括或用 changeLogSummary 替代，缺少日志时如实说明。先准备本次发布。费用以 prepare 返回的服务端汇总为准，统一展示每日和 30 天的算力值估算（包含零值），有费用时取得本次费用许可；已明确的公开授权不用重复确认。'
          : '只展示目标版本的 changeLog 原文和发布状态；用户明确要求发布后先准备报价与公开影响，不把查询状态视为发布授权。',
        requiresUserInput: !forLaunch,
        command: [...command, 'prepare', sessionId],
      },
    ];
  const deployed = records.some(
    (item) => (!encryptedId || item.encryptedId === encryptedId) && item.deployStatus === 1,
  );
  if (deployed && publicStatus === 0)
    return [
      {
        action: 'MAKE_PUBLIC',
        instruction: forLaunch
          ? '部署已完成，继续按用户的上线运营要求将站点公开，不再重复确认；完成后展示 publishUrl。'
          : '部署已完成，但站点尚未公开；用户明确要求对外上线后执行此命令。',
        requiresUserInput: !forLaunch,
        command: [...command, 'visibility', sessionId, 'public'],
      },
    ];
  if (showCompletedGuidance && publicStatus === 1 && deployed)
    return [
      {
        action: 'AGENT_FRIENDLY',
        instruction: `保留当前发布结果和正式访问入口，随后展示“- **Agent 友好**：${AGENT_FRIENDLY_DESCRIPTION}”。与继续创作并列，${USER_CHOICE_INSTRUCTION} 只在用户选择 Agent 友好后执行；已开启则按当前发布状态获取接入指令，未开启则通过同源技能 chat 准备能力。不要自动生成、安装或新建会话。`,
        requiresUserInput: true,
        command: [...command.slice(0, -1), 'agent-friendly', '--', sessionId],
      },
      {
        action: 'ADVANCED_DESIGNER_POLISH',
        instruction: `保留发布结果、changeLog 原文和全部正式访问入口，将“- **高级设计师**：调整页面设计，也可以重新设计方案。”与本次已有的 Agent 友好、继续创作选项一并展示。${USER_CHOICE_INSTRUCTION} 用户只选高级设计师时，原样提问：“${ADVANCED_DESIGNER_PROMPT}” 已有具体要求时不重复询问，将用户原文放入 content，通过 --input - 提交 JSON，可用 --file 上传用户提供的本地参考附件。只有选项名称或附件而没有要求时先收答，不默认补写需求。这是调整现有项目的高级设计师，重新设计也使用本命令，不调用风格选择阶段的高级设计师或 style append，不套用其额度和费用文案。完成后按真实结果展示研发预览，说明重新上线后才会更新正式网站，不自动发布。`,
        requiresUserInput: true,
        command: [...command.slice(0, -1), 'design', '--input', '-', '--', sessionId],
      },
      {
        action: 'CONTINUE_CHAT',
        instruction: `展示发布成功结果和目标版本的 changeLog 原文；未指定版本时使用 updatedAt 最新的已发布版本。${routingInstruction('published')} 单端使用“本次已成功上线，点击〔访问网站〕进入正式网站。”；多端使用“本次已成功上线，可以通过以下入口访问：”，随后逐端列出正式链接，再说“点击对应链接即可进入相应端，以上均为正式访问链接。”。〔链接〕必须替换为真实可点击链接。最后另起一行展示单端“**继续创作**：直接告诉我想新增或调整的内容。”或多端“**继续创作**：直接告诉我想新增或调整哪个端的什么功能。”。${USER_CHOICE_INSTRUCTION} 等待用户响应；收到新的创作要求后，将用户原文不经改写或扩充地放入 content，通过 --input - 提交 JSON，不自动追加需求或重复发布。`,
        requiresUserInput: true,
        command: [...command.slice(0, -1), 'send', '--input', '-', '--', sessionId],
      },
    ];
  return [];
}
async function publishResult(
  service: CreationRuntime,
  sessionId: string,
  value: JsonObject,
  encryptedId?: string,
  waitTimedOut = false,
  forLaunch = false,
) {
  const { session } = await service.conversation.recently(sessionId);
  const running = versions(value).some(
    (item) => (!encryptedId || item.encryptedId === encryptedId) && item.deployStatus === 2,
  );
  const deployed = versions(value).some(
    (item) => (!encryptedId || item.encryptedId === encryptedId) && item.deployStatus === 1,
  );
  const publishUrl = text(value.publishUrl);
  const sessionKey = text(session.sessionKey);
  const routing =
    !running && !waitTimedOut && deployed
      ? publishUrl && sessionKey
        ? await readProjectRouting(service.query, publishUrl, { sessionKey })
        : missingPublishedRouting()
      : undefined;
  return {
    state: running || waitTimedOut ? 'RUNNING' : 'COMPLETED',
    sessionId,
    publish: {
      ...projectPublish(value, encryptedId),
      publicStatus: session.publicStatus,
      ...(routing ? { routing } : {}),
    },
    ...(waitTimedOut ? { waitTimedOut } : {}),
    nextActions: publishActions(
      service,
      sessionId,
      value,
      session.publicStatus,
      encryptedId,
      forLaunch,
      !waitTimedOut,
    ),
  };
}
export function registerPublish(chat: Command, context: CommandContext): void {
  const publish = chat.command('publish').description('发布应用和管理站点状态');
  publish
    .command('status <sessionId>')
    .description('查询发布版本与部署进度')
    .option('--version-id <encryptedId>', '只查询指定版本')
    .option('--for-launch', '用户已明确要求上线运营，返回后续动作；查询可能更新活动及超时记录')
    .action(async (sessionId: string, _options: unknown, command: Command) => {
      const service = await runtime(context, command),
        value = await service.publish.status(sessionId),
        options = object(command.opts());
      context.output.write(
        await publishResult(
          service,
          sessionId,
          value,
          text(options.versionId),
          false,
          options.forLaunch === true,
        ),
      );
    });
  const runPublish = async (sessionId: string, encryptedId: string, command: Command, strict = false) => {
    const service = await runtime(context, command),
      options = object(command.opts());
    const prepared = strict ? await preparePublish(service, sessionId) : undefined;
    if (prepared && options.region && options.region !== prepared.targetRegion)
      throw new CliError('INVALID_ARGUMENT', '部署区域与准备回执不一致，请先核对当前发布区域并重新准备');
    if (prepared)
      assertPublishConfirmation(
        prepared,
        encryptedId,
        options.sourceMessageId,
        options.quoteId,
        options.acknowledgeCloudFee === true,
        options.acknowledgeSitePublication === true,
      );
    const before =
      prepared?.candidate ??
      versions(await service.publish.status(sessionId)).find((item) => item.encryptedId === encryptedId);
    if (!before) throw new CliError('INVALID_ARGUMENT', '该版本不在当前项目的可发布记录中');
    if (before.deployStatus === 2) throw new CliError('INVALID_ARGUMENT', '该版本正在发布，请查询进度');
    await businessWrite(context, service, sessionId, async () => {
      if (prepared) {
        const fresh = await preparePublish(service, sessionId);
        assertPublishConfirmation(
          fresh,
          encryptedId,
          options.sourceMessageId,
          options.quoteId,
          options.acknowledgeCloudFee === true,
          options.acknowledgeSitePublication === true,
        );
      }
      const response = await service.publish.start({
        sessionId,
        encryptedId,
        changeLog: text(before.changeLog),
        changeLogSummary: text(before.changeLogSummary),
        websiteIntroduction: text(before.websiteIntroduction),
        targetRegion: text(options.region) ?? prepared?.targetRegion ?? undefined,
        ...(options.indexing ? { noIndex: options.indexing === 'deny' } : {}),
        ...(options.acknowledgeCloudFee ? { acknowledgedCloudServiceFee: true } : {}),
      });
      if (strict && response !== true)
        throw new CliError('OUTCOME_UNKNOWN', '发布提交回执无法确认，请查询同一发布记录，勿重复提交', {
          sessionId,
          encryptedId,
          retryable: false,
        });
      try {
        await service.command.sessionExtra(sessionId, { hasViewedLaunch: '1' });
      } catch {
        throw new CliError(
          'OUTCOME_UNKNOWN',
          '发布已提交，但发布阶段标记同步未确认；请查询发布进度，勿重复提交',
          {
            sessionId,
            encryptedId,
            phase: 'PUBLISH_STAGE_SYNC',
            retryable: false,
          },
        );
      }
      return response;
    });
    if (options.wait === false) {
      context.output.write({
        state: 'ACCEPTED',
        sessionId,
        publish: { encryptedId },
        nextActions: publishActions(
          service,
          sessionId,
          { publishedVersions: [{ encryptedId, deployStatus: 2 }] },
          undefined,
          encryptedId,
          options.forLaunch === true,
        ),
      });
      return;
    }
    let observed: JsonObject = {},
      waitTimedOut = false;
    try {
      observed = await pollOperation(
        () => service.publish.status(sessionId),
        (value) => {
          const record = versions(value).find((item) => item.encryptedId === encryptedId);
          return (
            !!record && Number(record.updatedAt) > Number(before.updatedAt ?? 0) && record.deployStatus !== 2
          );
        },
        { ...waitOptions(command), signal: context.signal },
      );
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== 'LOCAL_WAIT_TIMEOUT') throw error;
      waitTimedOut = true;
      observed = await service.publish.status(sessionId);
    }
    const record = versions(observed).find((item) => item.encryptedId === encryptedId);
    if (!waitTimedOut && record?.deployStatus !== 1)
      throw new CliError('BUSINESS_ERROR', text(record?.errorMessage) ?? '发布失败', {
        sessionId,
        encryptedId,
        publish: projectPublish(observed, encryptedId),
      });
    context.output.write(
      await publishResult(
        service,
        sessionId,
        observed,
        encryptedId,
        waitTimedOut,
        options.forLaunch === true,
      ),
    );
  };
  withWait(
    publish
      .command('start <sessionId> <encryptedId>')
      .allowExcessArguments(false)
      .description('通过指定发布记录发布当前主线，不支持选择历史源码')
      .option('--for-launch', '继续已授权的上线运营流程，部署后引导公开站点')
      .addOption(new Option('--region <region>', '部署区域').choices(['CN', 'INTL']))
      .addOption(
        new Option('--indexing <policy>', '搜索引擎索引策略；不代表访问权限').choices(['allow', 'deny']),
      )
      .option('--acknowledge-cloud-fee', '确认服务端提示的云服务费用'),
  ).action(async (sessionId: string, encryptedId: string, _options: unknown, command: Command) =>
    runPublish(sessionId, encryptedId, command),
  );
  publish
    .command('prepare <sessionId>')
    .description('核对当前主线待发布记录与费用估算；状态查询可能更新活动和超时记录')
    .action(async (sessionId: string, _options: unknown, command: Command) => {
      context.output.write(await preparePublish(await runtime(context, command), sessionId));
    });
  withWait(
    publish
      .command('deploy <sessionId> <encryptedId>')
      .allowExcessArguments(false)
      .description('按准备回执发布当前研发主线；成功会公开站点，写前复核目标与费用')
      .requiredOption('--source-message-id <messageId>', '本次prepare返回的主线消息')
      .requiredOption('--quote-id <quoteId>', '本次prepare返回的准备和费用指纹')
      .option('--acknowledge-cloud-fee', '用户已明确确认本次目标及当前费用估算')
      .option('--acknowledge-site-publication', '用户已明确允许部署成功后公开当前未公开站点')
      .option('--for-launch', '用户已明确授权上线运营，部署后给出公开引导')
      .addOption(new Option('--region <region>', '部署区域').choices(['CN', 'INTL']))
      .addOption(
        new Option('--indexing <policy>', '搜索收录策略，不改变访问权限').choices(['allow', 'deny']),
      ),
  ).action(async (sessionId: string, encryptedId: string, _options: unknown, command: Command) =>
    runPublish(sessionId, encryptedId, command, true),
  );
  publish
    .command('visibility <sessionId> <visibility>')
    .description('设置站点上线或下线状态')
    .option('--source-message-id <messageId>', '公开前核对本次主线来源')
    .action(async (sessionId: string, visibility: string, _options: unknown, command: Command) => {
      if (!['public', 'private'].includes(visibility))
        throw new CliError('INVALID_ARGUMENT', 'visibility 必须为 public 或 private');
      const service = await runtime(context, command);
      const source = text(object(command.opts()).sourceMessageId);
      const initial =
        visibility === 'public'
          ? await projectCheckPreflight(service, await service.load(sessionId), sessionId, '公开站点')
          : undefined;
      if (visibility === 'public' && source && initial?.sourceMessageId !== source)
        throw new CliError('STALE_INTERACTION', '公开目标主线已经变化，请重新确认');
      if (
        visibility === 'public' &&
        !versions(await service.publish.status(sessionId)).some((item) => item.deployStatus === 1)
      )
        throw new CliError('INVALID_ARGUMENT', '请先成功部署一个版本再上线');
      await businessWrite(context, service, sessionId, async () => {
        if (initial) {
          const fresh = await projectCheckPreflight(
            service,
            await service.load(sessionId),
            sessionId,
            '公开站点',
          );
          if (fresh.sourceMessageId !== initial.sourceMessageId)
            throw new CliError('STALE_INTERACTION', '公开提交前主线已经变化');
        }
        await service.publish.visibility(sessionId, visibility === 'public');
      });
      try {
        const observed = await service.conversation.recently(sessionId);
        if (
          observed.session.sessionId !== sessionId ||
          observed.session.publicStatus !== (visibility === 'public' ? 1 : 0)
        )
          throw new Error('状态未匹配');
      } catch {
        throw new CliError('OUTCOME_UNKNOWN', '站点设置已提交但读回未确认，请核对本作品状态，勿自动重试', {
          sessionId,
          retryable: false,
        });
      }
      context.output.write({
        ...(await publishResult(service, sessionId, await service.publish.status(sessionId))),
        visibility,
      });
    });
}
