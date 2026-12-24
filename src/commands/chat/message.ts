/** 创建与续写共用的消息输入、附件上传和发送流程。@author xiuyu.yi */
import type { Command } from 'commander';
import { z } from 'zod';
import { object, text } from '../../contracts/value.js';
import { CliError } from '../../output/exit-codes.js';
import { requestChannel } from '../../config/request-channel.js';
import { resolveSourceExpert } from '../../config/source-expert.js';
import { COMMAND_NAME } from '../../config/constants.js';
import { AutoModeApi, managedEntryNotice } from '../../api/auto-mode-api.js';
import { MANAGED_PROGRESS_GUIDE } from '../../output/managed-task-reminder.js';
import { prepareUploadFiles } from '../../api/upload-files.js';
import { uploadAttachment } from '../../api/upload-api.js';
import type { InputAttachment } from '../../api/upload-api.js';
import { currentRound, roundMessage } from '../../conversation/round-selector.js';
import {
  AUTO_TEST_DEFAULT_MESSAGE,
  AUTO_TEST_OPERATION_KEY,
  AUTO_TEST_SOURCE_KEY,
} from '../../conversation/auto-test.js';
import { hasCompletedCreationResult } from '../../conversation/next-actions.js';
import { projectCheckPreflight } from '../../conversation/project-check-preflight.js';
import {
  CODE_REVIEW_DEFAULT_MESSAGE,
  CODE_REVIEW_OPERATION_KEY,
  CODE_REVIEW_SOURCE_KEY,
} from '../../conversation/code-review.js';
import type { CommandContext } from '../shared.js';
import { runtime, readInput, withWait, waitOptions, businessWrite } from '../shared.js';

const inputSchema = z
  .object({
    content: z.string().optional(),
    message: z.string().optional(),
  })
  .strict();
export const appendValue = (value: string, previous: Array<string>): Array<string> => [...previous, value];
export function messageOptions(command: Command): Command {
  return withWait(
    command
      .option('--message <text>', '需求文本')
      .option('--input <file>', '仅含 content 或 message 文本字段的 JSON 文件，- 表示标准输入')
      .option('--file <path>', '上传本地附件，可重复使用；格式和大小以服务端限制为准', appendValue, []),
  );
}
export async function sendMessage(
  context: CommandContext,
  sessionId: string | undefined,
  command: Command,
  check?: 'test' | 'review',
): Promise<void> {
  if (sessionId !== undefined && !sessionId.trim())
    throw new CliError('INVALID_ARGUMENT', '请提供有效的项目 ID');
  const options = object(command.opts());
  const sourceExpert = sessionId === undefined ? resolveSourceExpert(command) : undefined;
  const autoMode = options.autoMode === true;
  if (
    autoMode &&
    (sessionId ||
      check ||
      options.wait !== false ||
      options.skipQuestion ||
      options.slides ||
      options.advanced)
  )
    throw new CliError(
      'INVALID_ARGUMENT',
      '全托管仅支持 create --auto-mode --no-wait，不能与演示、跳过问卷或高级设计师参数组合',
    );
  const skipQuestion = !sessionId && options.skipQuestion === true;
  if (options.advanced === true && !skipQuestion)
    throw new CliError('INVALID_ARGUMENT', '--advanced 只能与 create --skip-question 一起使用');
  const files = z.array(z.string()).parse(options.file ?? []);
  const testFollowup = text(options.testFollowup),
    reviewFollowup = text(options.reviewFollowup);
  if (testFollowup && reviewFollowup)
    throw new CliError('INVALID_ARGUMENT', '不能同时回复自动测试和代码审查报告');
  const followup = reviewFollowup ?? testFollowup;
  const checkKind = check ?? (reviewFollowup ? 'review' : testFollowup ? 'test' : undefined);
  const label = checkKind === 'review' ? '代码审查' : '自动测试';
  const operationKey = checkKind === 'review' ? CODE_REVIEW_OPERATION_KEY : AUTO_TEST_OPERATION_KEY;
  const sourceKey = checkKind === 'review' ? CODE_REVIEW_SOURCE_KEY : AUTO_TEST_SOURCE_KEY;
  const hasMessage = typeof options.message === 'string',
    hasInput = typeof options.input === 'string';
  if ((hasMessage && hasInput) || (!check && !hasMessage && !hasInput && !files.length))
    throw new CliError(
      'INVALID_ARGUMENT',
      '请指定 --message、--input 或 --file；--message 与 --input 不能同时使用',
    );
  const raw =
    typeof options.input === 'string'
      ? await readInput(options.input)
      : {
          content:
            options.message ??
            (check === 'review'
              ? CODE_REVIEW_DEFAULT_MESSAGE
              : check === 'test'
                ? AUTO_TEST_DEFAULT_MESSAGE
                : undefined),
        };
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success || (parsed.data.content !== undefined && parsed.data.message !== undefined))
    throw new CliError(
      'INVALID_ARGUMENT',
      'JSON 只接受 content 或 message 文本字段，不能同时提供；附件请使用 --file，不接受内联内容或附件 URL',
    );
  const input = parsed.data,
    content = input.content ?? input.message ?? '';
  if (!content.trim() && (check || !files.length))
    throw new CliError(
      'INVALID_ARGUMENT',
      check ? `${label}范围不能为空；省略 --message 可检查刚才完成的内容` : '需求文本不能为空',
    );
  const service = await runtime(context, command);
  const managedCreation = autoMode ? await new AutoModeApi(service.client).creation() : undefined;
  const preparedFiles = await prepareUploadFiles(service, files);
  const previous = sessionId ? await service.load(sessionId) : undefined;
  if (sessionId && previous && !checkKind && !autoMode) {
    const current = await service.inspect(previous);
    if (
      current.styleGeneration &&
      !(current.choices ?? []).some((choice) => choice.selected) &&
      ['RUNNING', 'NEEDS_SELECTION'].includes(current.state)
    ) {
      throw new CliError(
        'INVALID_ARGUMENT',
        current.state === 'RUNNING'
          ? '当前正在生成风格方案，请先等待生成完成并引导用户选择方案，不要直接调用 chat send'
          : '当前已有待选风格方案，请先重新展示方案并引导用户完成风格选择（chat style select 或 chat style append），选定后再继续修改，不要直接调用 chat send',
        {
          sessionId,
          observedState: service.withGuidance(current),
        },
      );
    }
  }
  const checkPreflight =
    checkKind && previous && sessionId
      ? await projectCheckPreflight(service, previous, sessionId, label)
      : undefined;
  let operation: 'test' | 'review' | 'repair' | undefined;
  if (checkKind && previous) {
    if (previous.extra.agentRuntime === 'shire')
      throw new CliError('INVALID_ARGUMENT', `当前处于探索阶段，请先完成研发，再对已有功能执行${label}`);
    const current = await service.inspect(previous);
    const currentCheck = checkKind === 'review' ? current.codeReview : current.autoTest;
    if (followup && (!currentCheck || currentCheck.sourceMessageId !== followup))
      throw new CliError('STALE_INTERACTION', `${label}报告已被后续对话替换，请重新查询当前状态`);
    if (
      (await service.taskProgress.hasPendingSubagentWork(previous.session.sessionId)) ||
      current.interactions.some((item) => item.kind !== 'SELECT_FEATURES') ||
      !(
        ['FAILED', 'INTERRUPTED', 'CANCELLED', 'PAUSED'].includes(current.state) ||
        hasCompletedCreationResult(current)
      )
    )
      throw new CliError('INVALID_ARGUMENT', `请先等待当前任务结束或回答当前问题，再发起${label}或后续修复`, {
        sessionId,
        observedState: service.withGuidance(current),
      });
    operation = check ?? 'repair';
  }
  const attachments: InputAttachment[] = [];
  for (const file of preparedFiles) attachments.push(await uploadAttachment(service, file, sessionId));
  const previousMessageId = previous ? roundMessage(previous, currentRound(previous))?.messageId : undefined;
  const create = sessionId ? undefined : await service.config.creation(content);
  const response = await businessWrite(context, service, sessionId, async () => {
    if (checkPreflight && sessionId) {
      const fresh = await projectCheckPreflight(service, await service.load(sessionId), sessionId, label);
      if (fresh.sourceMessageId !== checkPreflight.sourceMessageId)
        throw new CliError('STALE_INTERACTION', '检查提交前主线已变化，请重新确认目标和范围');
    }
    return service.command.chat({
      sessionId,
      content,
      ...(attachments.length ? { attachments } : {}),
      model: text(options.model),
      workspaceId: text(options.workspaceId),
      ...(autoMode ? { autoMode: 1 as const } : {}),
      ...(operation
        ? {
            roundExtra: {
              [operationKey]: operation,
              ...(followup ? { [sourceKey]: followup } : {}),
            },
            businessParams: {
              business_type:
                check === 'review' ? 'issue_review' : check === 'test' ? 'auto_test' : 'casual_chat',
            },
          }
        : {}),
      ...(create
        ? {
            sessionExtra: {
              // 新建项目直接进入 Stage 1（构想阶段）。
              agentRuntime: managedCreation?.agentRuntime ?? 'glow',
              hasSlidesIntent: options.slides === true ? '1' : '0',
              hasClarifiedPrd: '0',
              generatedByBranch: '1',
              version: '6',
              source: requestChannel,
              ...(sourceExpert ? { sourceExpert } : {}),
            },
            ...(options.slides === true
              ? { businessParams: { business_type: 'stage1_action', action: 'slides' } }
              : {}),
            roundExtra: {
              ROUND_LANGUAGE: create.language,
            },
          }
        : {}),
    });
  });
  const created = object(response);
  if (autoMode) {
    const id = text(created.sessionId)!;
    let managed;
    try {
      managed = await new AutoModeApi(service.client).status(id);
    } catch {
      // 创建已经接纳；读取失败不能诱导用户重复创建或领取试用。
    }
    context.output.write({
      state: 'ACCEPTED',
      sessionId: id,
      messageId: created.messageId,
      replyMessageId: created.replyMessageId,
      managed,
      entryNotice: {
        ...managedEntryNotice(managed?.billingMode),
        progressGuide: MANAGED_PROGRESS_GUIDE,
      },
      nextActions: [
        {
          action: 'WAIT_AUTO_MODE',
          requiresUserInput: false,
          command: [
            COMMAND_NAME,
            '--endpoint',
            service.client.config.endpoint,
            '--locale',
            service.client.config.locale,
            'chat',
            'auto-mode',
            'wait',
            ...(text(created.replyMessageId) ? ['--entry-message-id', String(created.replyMessageId)] : []),
            '--',
            id,
          ],
          instruction:
            '全托管已接纳，持续展示真实对话和进度，等待同一项目整次托管结束；不得调用普通 chat wait 或手工选择方案、批准规划、勾选功能、重复发布。状态尚未同步时先查询，不重复创建。',
        },
      ],
    });
    return;
  }
  if (
    checkPreflight &&
    ((created.sessionId !== undefined && created.sessionId !== sessionId) ||
      !text(created.messageId)?.trim() ||
      created.messageId === checkPreflight.sourceMessageId)
  )
    throw new CliError('OUTCOME_UNKNOWN', '检查已提交但回执来源无法确认，请查询本次作品，勿重复提交', {
      sessionId,
      retryable: false,
    });
  let submitted = created;
  if (skipQuestion) {
    const createdSessionId = text(created.sessionId);
    // glowChat 的 replyMessageId 是用户消息；messageId 是 Agent 消息，不能作为 Stage2 锚点。
    const anchor = text(created.replyMessageId);
    if (!createdSessionId || !anchor)
      throw new CliError(
        'OUTCOME_UNKNOWN',
        '项目已创建，但创建回执缺少生成方案所需的消息标识；请查看项目进度，勿重复创建',
        {
          sessionId: createdSessionId,
          messageId: anchor,
          retryable: false,
        },
      );
    try {
      submitted = await service.generateImmediateStyles(
        createdSessionId,
        anchor,
        content,
        attachments,
        options.advanced === true ? 1 : 0,
        text(options.model),
      );
    } catch (error) {
      if (error instanceof CliError)
        throw new CliError(
          error.code,
          `项目已创建，方案生成${error.code === 'OUTCOME_UNKNOWN' || error.code === 'INTERRUPTED' ? '结果待确认' : '未完成'}：${error.message}`,
          {
            ...error.details,
            sessionId: createdSessionId,
            preReplyMessageId: anchor,
            retryable: false,
          },
        );
      throw error;
    }
  }
  context.output.write(
    await service.accepted(
      {
        ...submitted,
        progressTitle: content,
        ...(operation
          ? checkKind === 'review'
            ? { codeReviewPhase: operation }
            : { autoTestPhase: operation }
          : {}),
      },
      sessionId,
      options.wait !== false,
      {
        ...waitOptions(command),
        previousMessageId,
      },
    ),
  );
}
