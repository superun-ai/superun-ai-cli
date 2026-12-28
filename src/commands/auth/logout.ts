/** 清除本地 PAT。@author xiuyu.yi */
import type { Command } from 'commander';
import { requestChannel } from '../../config/request-channel.js';
import type { CommandContext } from '../shared.js';

export function registerLogout(auth: Command, context: CommandContext): void {
  auth
    .command('logout')
    .description('清除本地 PAT')
    .action(async () => {
      await context.patStore.clear();
      if (requestChannel === 'workbuddy') {
        context.output.log(
          '已清除本地凭据。若要撤销服务端授权，请在个人中心核对令牌名称和创建时间后删除：https://superun.com/web/user-profile?tab=tokens',
        );
      }
      if (process.env.SUPERUN_PAT !== undefined)
        context.output.log('本地 PAT 已清除；SUPERUN_PAT 环境变量仍有效，请在终端执行 unset SUPERUN_PAT。');
      context.output.write({
        state: 'LOGGED_OUT',
        environmentCredentialPresent: process.env.SUPERUN_PAT !== undefined,
      });
    });
}
