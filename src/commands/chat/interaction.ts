import { questionPages } from '../../interactions/question-pages.js';
import { collectInteractions } from '../../interactions/registry.js';
import { projectText } from '../../conversation/text-projector.js';
import { readFormSpec, runLocalFormSession } from '../../interactions/local-form-server.js';
/** 提交当前交互的回答。@author xiuyu.yi */
import type { Command } from 'commander';
import type { CommandContext } from '../shared.js';
import { runtime, readInput, withWait, waitOptions, businessWrite, positive } from '../shared.js';
import { object, requiredText } from '../../contracts/value.js';
import { CliError } from '../../output/exit-codes.js';

export function registerInteraction(chat: Command, context: CommandContext): void {
  const interaction = chat.command('interaction').description('回答或跳过交互');
  interaction
    .command('pages <sessionId> <interactionId>')
    .description('生成完整问题分页及本页都不选控件')
    .requiredOption('--max-options <count>', '宿主每页选项容量，包含本页都不选', positive)
    .action(async (sessionId: string, interactionId: string, _options: unknown, command: Command) => {
      const service = await runtime(context, command);
      const result = await service.state(sessionId);
      const current = result.interactions.find((item) => item.interactionId === interactionId);
      if (!current) {
        // 分页是只读操作，旧问题消失时返回刚查询的当前状态，不诱导重交旧答案。
        context.output.write({
          ...result,
          interactionRefresh: {
            reason: 'STALE_INTERACTION',
            requestedInteractionId: interactionId,
            instruction:
              '旧问题已结束或被替换，按当前 state、interactions 和 nextActions 继续；没有实际问题时继续查询，不要求用户去网页处理，不提交旧答案。',
          },
        });
        return;
      }
      context.output.write({
        state: 'NEEDS_INPUT',
        sessionId,
        presentation: questionPages(current, command.opts<{ maxOptions: number }>().maxOptions),
      });
    });
  withWait(
    interaction
      .command('form <sessionId> <interactionId>')
      .description('启动本机一次性安全表单页供用户填写或扫码确认，提交后自动继续'),
    '表单提交受理后不继续等待后续创作',
  )
    .option('--form-timeout <seconds>', '等待用户提交本地表单的超时秒数', positive)
    .option('--open', '同时使用系统默认浏览器打开本地表单页')
    .action(async (sessionId: string, interactionId: string, _options: unknown, current: Command) => {
      const options = object(current.opts());
      const service = await runtime(context, current);
      const view = await service.load(sessionId);
      const binding = collectInteractions(view).find(
        (item) => item.interaction.interactionId === interactionId,
      );
      if (!binding)
        throw new CliError('STALE_INTERACTION', '交互已结束或被新问题替换，请重新查询当前状态', {
          sessionId,
        });
      if (binding.interaction.kind !== 'ASK_USER_FORM')
        throw new CliError('INVALID_ARGUMENT', '当前交互不是表单或确认卡片，请使用 reply 提交', {
          sessionId,
          interactionId,
          kind: binding.interaction.kind,
        });
      const contextText = projectText([binding.round])
        .messages.filter((message) => message.role === 'assistant')
        .map((message) => message.text)
        .join('\n\n');
      const spec = readFormSpec(
        sessionId,
        interactionId,
        object(binding.interaction.details),
        contextText,
        service.client.config.locale,
      );
      const formTimeout =
        typeof options.formTimeout === 'number' && options.formTimeout > 0 ? options.formTimeout : 600;
      const response = await runLocalFormSession({
        spec,
        output: context.output,
        signal: context.signal,
        timeoutSeconds: formTimeout,
        openBrowser: options.open === true,
        onSubmit: async (replyInput) =>
          object(
            await businessWrite(context, service, sessionId, () =>
              service.reply(sessionId, interactionId, replyInput),
            ),
          ),
      });
      const result = await service.accepted(object(response), sessionId, options.wait !== false, {
        ...waitOptions(current),
        submittedInteractionId: interactionId,
      });
      context.output.write(result);
    });
  for (const action of ['reply', 'skip']) {
    const command = withWait(
      interaction
        .command(`${action} <sessionId> <interactionId>`)
        .description(action === 'reply' ? '提交回答' : '跳过当前交互'),
      '本次回答处理结束后，不继续等待后续创作',
    );
    if (action === 'reply')
      command
        .requiredOption('--input <file>', '回答 JSON 文件，- 表示标准输入')
        .option('--agent-create-only', '智能体搭建专属模式：只创建配置，不开发后台或运行智能体');
    command.action(async (sessionId: string, interactionId: string, _options: unknown, current: Command) => {
      const options = object(current.opts()),
        service = await runtime(context, current);
      const input =
        action === 'skip' ? { action: 'SKIP' } : await readInput(requiredText(options.input, 'input'));
      const response = await businessWrite(context, service, sessionId, () =>
        service.reply(sessionId, interactionId, input, options.agentCreateOnly === true),
      );
      const creation = object(object(response).managedAgentCreation);
      const created =
        creation.createOnly === true &&
        creation.resourceSessionId === sessionId &&
        typeof creation.agentId === 'string'
          ? {
              createOnly: true,
              resourceSessionId: sessionId,
              agentId: creation.agentId,
              ...(typeof creation.memoryStoreId === 'string'
                ? { memoryStoreId: creation.memoryStoreId }
                : {}),
              skillIds: Array.isArray(creation.skillIds)
                ? creation.skillIds.filter((id) => typeof id === 'string')
                : [],
              adminPanelRequested: false,
              checkpoint: creation.checkpoint,
            }
          : undefined;
      let result;
      try {
        result = await service.accepted(
          object(response),
          sessionId,
          created ? false : options.wait !== false,
          {
            ...waitOptions(current),
            submittedInteractionId: interactionId,
          },
        );
      } catch (error) {
        if (!created) throw error;
        throw new CliError(
          error instanceof CliError ? error.code : 'OUTCOME_UNKNOWN',
          error instanceof Error ? error.message : '资源已创建，但后续状态查询未完成，勿重复创建',
          { ...(error instanceof CliError ? error.details : {}), managedAgentCreation: created },
        );
      }
      context.output.write({
        ...result,
        ...(created ? { managedAgentCreation: created } : {}),
      });
    });
  }
}
