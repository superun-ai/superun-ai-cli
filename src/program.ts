/** 命令树与公共选项。@author xiuyu.yi */
import { registerGiftCard } from './commands/gift-card.js';
import { registerWorkspace } from './commands/workspace.js';
import { Command, Option } from 'commander';
import { COMMAND_NAME, PACKAGE_VERSION } from './config/constants.js';
import type { CommandContext } from './commands/shared.js';
import { requireCredentials, rememberExplicitSession } from './commands/shared.js';
import { registerAuth } from './commands/auth/index.js';
import { registerSession } from './commands/session/index.js';
import { registerProduct } from './commands/order/purchase.js';
import { assertMainPurchaseSite } from './api/purchase-api.js';
import { runtimeConfig } from './config/runtime-config.js';
import { registerOrder } from './commands/order/index.js';
import { registerBill } from './commands/bill/index.js';
import { registerSite } from './commands/site/index.js';
import { registerMarket } from './commands/market/index.js';
import { registerPpt } from './commands/ppt/index.js';
import { registerClone } from './commands/clone.js';
import { registerAgent } from './commands/agent/index.js';
import { registerFactory } from './commands/factory/index.js';
import { registerApp } from './commands/app/index.js';
import { registerFreeQuota } from './commands/free-quota.js';
import { registerChat } from './commands/chat/index.js';
import { registerUpdate } from './commands/system/update.js';
import { registerVersion } from './commands/system/version.js';

export function createProgram(
  context: CommandContext,
  hooks: {
    beforeBusiness: () => Promise<void>;
    update: () => Promise<{ version: string }>;
  },
): Command {
  const program = new Command()
    .name(COMMAND_NAME)
    .description(
      '通过需求梳理、架构设计与开发协作，将网站和应用的想法转化为可持续迭代、可部署运维的生产级系统。',
    )
    .version(PACKAGE_VERSION)
    .addOption(new Option('--endpoint <URL>').hideHelp())
    .option('--locale <language>', '回复语言', 'zh-CN')
    .addOption(new Option('--name <name>').hideHelp())
    .exitOverride()
    .configureOutput({ writeErr: () => undefined });
  program.hook('preAction', async (_root, action) => {
    context.connection = undefined;
    context.sessionBinding = undefined;
    context.selectedSessionId = undefined;
    context.selectionRequestedAt = new Date().toISOString();
    context.rememberSession = undefined;
    const rootCommand = action.parent === program;
    const authCommand = action.parent?.name() === 'auth' && action.parent.parent === program;
    const factoryInstanceCommand =
      action.parent?.name() === 'instance' &&
      action.parent.parent?.name() === 'factory' &&
      action.parent.parent.parent === program;
    const hostDrivenFactoryStep =
      action.name() === 'step' &&
      action.parent?.name() === 'factory' &&
      action.parent.parent === program &&
      Boolean(action.opts<{ hostEntry?: string }>().hostEntry?.trim());
    const offline =
      (rootCommand && (action.name() === 'version' || action.name() === 'update')) ||
      (authCommand && action.name() === 'logout') ||
      (action.parent?.name() === 'clone' && action.name() === 'prepare') ||
      (factoryInstanceCommand && action.name() === 'status');
    if (offline || action === program) return;
    if (
      (action.parent?.name() === 'gift-card' && action.name() === 'channel-issue') ||
      action.parent?.name() === 'product' ||
      (action.parent?.name() === 'order' && ['create', 'status', 'wait'].includes(action.name()))
    ) {
      assertMainPurchaseSite(runtimeConfig({ endpoint: action.optsWithGlobals().endpoint }).endpoint);
    }
    if (!authCommand) await hooks.beforeBusiness();
    if (!(authCommand && action.name() === 'login')) {
      await requireCredentials(
        context,
        action,
        !authCommand && !factoryInstanceCommand && !hostDrivenFactoryStep,
      );
    }
    rememberExplicitSession(context, action);
  });
  registerAuth(program, context);
  registerGiftCard(program, context);
  registerWorkspace(program, context);
  registerSession(program, context);
  registerProduct(program, context);
  registerOrder(program, context);
  registerBill(program, context);
  registerSite(program, context);
  registerMarket(program, context);
  registerPpt(program, context);
  registerClone(program, context);
  registerAgent(program, context);
  registerFactory(program, context);
  registerApp(program, context);
  registerFreeQuota(program, context);
  registerChat(program, context);
  registerUpdate(program, context.output, hooks.update);
  registerVersion(program, context.output);
  program.action(() => program.help());
  return program;
}
