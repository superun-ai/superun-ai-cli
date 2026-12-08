/** 渠道礼品卡。@author xiuyu.yi */
import { InvalidArgumentError, type Command } from 'commander';
import { issueChannelGiftCard, redeemGiftCard } from '../api/gift-card-api.js';
import { runtime, type CommandContext } from './shared.js';

export function registerGiftCard(program: Command, context: CommandContext): void {
  const giftCard = program.command('gift-card').description('礼品卡');
  giftCard
    .command('channel-issue')
    .description('领取或查询渠道礼品卡')
    .action(async (_options: unknown, command: Command) => {
      const { client } = await runtime(context, command);
      const result = await issueChannelGiftCard(client);
      if (result.state === 'AUTHORIZATION_REQUIRED') {
        context.output.write({
          ...result,
          instruction: '请打开授权链接完成授权，再领取礼品卡。',
        });
        return;
      }
      context.output.write(result);
    });
  giftCard
    .command('redeem')
    .argument('<code>', '礼品卡兑换码', (value: string) => {
      const code = value.trim();
      if (!code) {
        throw new InvalidArgumentError('兑换码不能为空');
      }
      return code;
    })
    .description('兑换礼品卡')
    .action(async (code: string, _options: unknown, command: Command) => {
      const { client } = await runtime(context, command);
      context.output.write(await redeemGiftCard(client, code));
    });
}
