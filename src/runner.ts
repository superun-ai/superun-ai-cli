/** 进程生命周期与统一错误出口。@author xiuyu.yi */
import { spawnSync } from 'node:child_process';
import { CommanderError } from 'commander';
import { createProgram } from './program.js';
import { OutputWriter } from './output/writer.js';
import { CliError } from './output/exit-codes.js';
import { PatStore } from './auth/pat-store.js';
import { hasProxyEnv, isFactoryTopCommand, supportsNodeEnvProxy } from './bot/instance/skill-renderer.js';
import { versionGate } from './update/version-gate.js';
import type { CommandContext } from './commands/shared.js';

class Reexecuted extends Error {
  constructor(readonly exitCode: number) {
    super('reexecuted');
  }
}
export type RunnerOptions = {
  output?: OutputWriter;
  patStore?: PatStore;
  makeRuntime?: CommandContext['makeRuntime'];
  checkVersion?: typeof versionGate;
};
export async function runCli(argv: Array<string>, options: RunnerOptions = {}): Promise<number> {
  const output = options.output ?? new OutputWriter();
  const isRealCliProcess = !options.makeRuntime && !options.output && Boolean(process.argv[1]);
  if (isFactoryTopCommand(argv) && hasProxyEnv()) {
    if (!supportsNodeEnvProxy()) {
      return output.fail(
        new CliError(
          'PROTOCOL_ERROR',
          `当前环境配置了 HTTP(S)_PROXY，但 Node.js ${process.version} 低于 v22.21.0，不支持原生 fetch 代理（NODE_USE_ENV_PROXY=1），请升级 Node.js 至 22.21.0+ 或 24.0.0+`,
        ),
      );
    }
    if (
      process.env.NODE_USE_ENV_PROXY !== '1' &&
      isRealCliProcess &&
      process.env.SUPERUN_AI_PROXY_REENTERED !== '1'
    ) {
      const child = spawnSync(process.execPath, [process.argv[1]!, ...argv], {
        stdio: 'inherit',
        env: { ...process.env, NODE_USE_ENV_PROXY: '1', SUPERUN_AI_PROXY_REENTERED: '1' },
      });
      return child.status ?? 1;
    }
  }
  const controller = new AbortController();
  let afterInput: (() => void) | undefined;
  const interrupt = () => {
    output.dispose();
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const checkVersion = options.checkVersion ?? versionGate;
  const context: CommandContext = {
    output,
    signal: controller.signal,
    patStore: options.patStore ?? new PatStore(),
    makeRuntime: options.makeRuntime,
  };
  try {
    const program = createProgram(context, {
      beforeBusiness: async () => {
        const result = await checkVersion(argv, output);
        if (result.reexecuted) throw new Reexecuted(result.exitCode ?? 0);
      },
      update: () => versionGate(argv, output, true),
    });
    // 认证完成后，仅为持续等待的业务命令启用旁路提醒；不改动各命令的执行逻辑。
    program.hook('preAction', (_root, command) => {
      const commandOptions = command.opts();
      const isChatWait =
        commandOptions.wait === true || (command.name() === 'wait' && command.parent?.name() === 'chat');
      const isFactoryStructuredWait =
        (command.name() === 'step' && command.parent?.name() === 'factory') ||
        ((command.name() === 'create' || command.name() === 'members') &&
          (command.parent?.name() === 'bot' || command.parent?.name() === 'group') &&
          command.parent?.parent?.name() === 'factory');
      if (!(isChatWait || isFactoryStructuredWait)) return;
      // 等待用户从标准输入提供需求或回答时不计时，也不额外读取输入流。
      if (commandOptions.input === '-' && !process.stdin.readableEnded) {
        afterInput = () => output.startTaskReminder();
        process.stdin.once('end', afterInput);
      } else output.startTaskReminder();
    });
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof Reexecuted) return error.exitCode;
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      return output.fail(new CliError('INVALID_ARGUMENT', error.message));
    }
    return output.fail(error);
  } finally {
    output.dispose();
    if (afterInput) process.stdin.off('end', afterInput);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
