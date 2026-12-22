/** 解析新建项目的来源专家标识；为空时不写入 sessionExtra。@author xiuyu.yi */
import type { Command } from 'commander';
import { CliError } from '../output/exit-codes.js';
import { object } from '../contracts/value.js';

const SOURCE_EXPERT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseSourceExpertOption(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SOURCE_EXPERT_PATTERN.test(trimmed)) {
    throw new CliError('INVALID_ARGUMENT', 'source-expert 格式无效');
  }
  return trimmed;
}

export function resolveSourceExpert(command: Command): string | undefined {
  const raw = object(command.opts()).sourceExpert;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new CliError('INVALID_ARGUMENT', 'source-expert 格式无效');
  return parseSourceExpertOption(raw);
}
