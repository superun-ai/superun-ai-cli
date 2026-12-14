/** 题卡修订签名、编号映射与服务端二维原文 / 开场自由文本协议还原。 */
import { createHash, randomUUID } from 'node:crypto';
import type { BotConversationMode, BotMessagePayload } from '../transport/bot-gateway-client.js';
import type { BotPendingQuestion } from './message-projector.js';
import type { ActionChoiceOption, ActionInputSpec, BotActionInput } from './contracts.js';
import { buildOpeningFreeTextAnswer } from './setup-protocol.js';
import { CliError } from '../output/exit-codes.js';

function isRecommendedLabel(label: string): boolean {
  return /(?:\(Recommended\)|（推荐）|\(推荐\))\s*$/i.test(label.trim());
}

export function computeQuestionRevision(pending: BotPendingQuestion): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        questionId: pending.questionId,
        sourceBotId: pending.sourceBotId ?? null,
        sourceConversationId: pending.sourceConversationId ?? null,
        questions: pending.questions,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export function computeLocalChoiceRevision(
  key: string,
  options: ActionChoiceOption[],
  resourceVersion?: string | number | null,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ key, resourceVersion: resourceVersion ?? null, options }))
    .digest('hex')
    .slice(0, 16);
}

/** 签发带一次性随机 nonce 的本地选择卡修订号，防止同一流程取消后重开同版本卡片时旧请求复放消费新卡片。 */
export function issueOneTimeChoiceRevision(
  key: string,
  options: ActionChoiceOption[],
  resourceVersion?: string | number | null,
): string {
  const digest = computeLocalChoiceRevision(key, options, resourceVersion);
  const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
  return `${digest}_${nonce}`;
}

export function projectPendingQuestionInputSpec(pending: BotPendingQuestion): ActionInputSpec {
  const revision = computeQuestionRevision(pending);
  if (pending.questions.length <= 1) {
    const q = pending.questions[0] ?? {
      question: pending.question,
      options: pending.options,
      multiSelect: pending.multiSelect,
      allowOther: pending.allowOther,
    };
    return {
      kind: 'choice',
      prompt: q.question,
      revision,
      multiSelect: Boolean(q.multiSelect),
      allowOther: q.allowOther === true,
      allowSkip: true,
      options: q.options.map((label, idx) => ({
        id: `opt_${idx}`,
        label,
        ...(isRecommendedLabel(label) ? { recommended: true } : {}),
      })),
    };
  }
  return {
    kind: 'multiQuestion',
    revision,
    allowSkip: true,
    questions: pending.questions.map((q, qIdx) => ({
      questionIndex: qIdx,
      prompt: q.question,
      multiSelect: Boolean(q.multiSelect),
      allowOther: q.allowOther === true,
      options: q.options.map((label, idx) => ({
        id: `q${qIdx}_opt_${idx}`,
        label,
        ...(isRecommendedLabel(label) ? { recommended: true } : {}),
      })),
    })),
  };
}

function resolveOptionIndex(token: string, optionCount: number, questionPrefix?: string): number {
  const trimmed = token.trim();
  if (questionPrefix && trimmed.startsWith(`${questionPrefix}_opt_`)) {
    const idx = Number(trimmed.slice(`${questionPrefix}_opt_`.length));
    if (Number.isInteger(idx) && idx >= 0 && idx < optionCount) return idx;
  }
  if (trimmed.startsWith('opt_')) {
    const idx = Number(trimmed.slice(4));
    if (Number.isInteger(idx) && idx >= 0 && idx < optionCount) return idx;
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const oneBased = Number(trimmed) - 1;
    if (oneBased >= 0 && oneBased < optionCount) return oneBased;
  }
  throw new CliError(
    'INVALID_ARGUMENT',
    `无效的选项标识 "${token}"，请从当前题卡的选项 ID（opt_0...）或编号（1..${optionCount}）中选择`,
  );
}

function formatHumanAnswerText(answers: string[][]): string {
  if (answers.length === 1) return answers[0]!.join('、');
  return answers.map((group, idx) => `${idx + 1}. ${group.join('、')}`).join('\n');
}

/**
 * 校验当前题卡修订并将结构化选择还原为网关消息载荷。
 * 当处于 setup 开场题卡且用户直接输入自由文本时，自动转为无 question_id 的开场补充协议以避免网关 422。
 */
export function resolveQuestionAnswerPayload(
  pending: BotPendingQuestion,
  input: BotActionInput | undefined,
  mode: BotConversationMode,
  options: {
    requireRevision?: boolean;
    leaderBotId?: string;
  } = {},
): BotMessagePayload {
  if (!input) {
    throw new CliError(
      'INVALID_ARGUMENT',
      '回答当前问题需要提供选项（selected / answers）、补充文本（text）或 skip',
    );
  }
  const expectedRevision = computeQuestionRevision(pending);
  const requireRevision = options.requireRevision !== false;
  if ((requireRevision && !input.revision) || (input.revision && input.revision !== expectedRevision)) {
    throw new CliError(
      'STALE_INTERACTION',
      !input.revision
        ? '提交题卡回答必须携带当前题卡的 input.revision，已刷新最新题卡避免旧答案误投新题'
        : '当前题卡已更新或修订号不匹配，请读取最新题卡后再提交回答',
      {
        expectedRevision,
        providedRevision: input.revision ?? null,
        questionId: pending.questionId,
      },
    );
  }

  const memberRoute =
    options.leaderBotId && pending.sourceBotId && pending.sourceBotId !== options.leaderBotId
      ? { to_bot_id: pending.sourceBotId }
      : {};

  if (input.skip === true) {
    return {
      text: '跳过',
      question_id: pending.questionId,
      question_skipped: true,
      ...memberRoute,
    };
  }

  const freeText = input.text?.trim();
  const hasSelected = Array.isArray(input.selected) && input.selected.length > 0;
  const hasMultiAnswers = Array.isArray(input.answers) && input.answers.length > 0;

  // 单题场景
  if (pending.questions.length <= 1 && !hasMultiAnswers) {
    const q = pending.questions[0] ?? {
      question: pending.question,
      options: pending.options,
      multiSelect: pending.multiSelect,
      allowOther: pending.allowOther,
    };
    if (!hasSelected && freeText) {
      if (!q.allowOther) {
        throw new CliError('INVALID_ARGUMENT', '当前题目仅支持从预设选项中选择，不支持自由输入');
      }
      if (mode === 'setup' && pending.isOpeningQuestion && !memberRoute.to_bot_id) {
        return {
          text: buildOpeningFreeTextAnswer(freeText, pending.questionId),
        };
      }
      return {
        text: freeText,
        question_id: pending.questionId,
        question_answers: [[freeText]],
        ...memberRoute,
      };
    }

    if (!hasSelected) {
      throw new CliError(
        'INVALID_ARGUMENT',
        '请选择至少一个选项（selected），或输入自定义文本（text），或设置 skip',
      );
    }
    const indices = [...new Set(input.selected!.map((tok) => resolveOptionIndex(tok, q.options.length)))];
    if (!q.multiSelect && indices.length > 1) {
      throw new CliError('INVALID_ARGUMENT', '当前题目为单选题，只能选择 1 个选项');
    }
    const pickedLabels = indices.map((idx) => q.options[idx]!);
    if (freeText) {
      if (!q.allowOther) {
        throw new CliError('INVALID_ARGUMENT', '当前题目不支持附加自定义文本');
      }
      if (!q.multiSelect) {
        throw new CliError('INVALID_ARGUMENT', '单选题不能同时选择预设项又附加其他文本');
      }
      pickedLabels.push(freeText);
    }
    const answers = [pickedLabels];
    return {
      text: formatHumanAnswerText(answers),
      question_id: pending.questionId,
      question_answers: answers,
      ...memberRoute,
    };
  }

  // 多题组合卡场景
  if (!hasMultiAnswers) {
    throw new CliError(
      'INVALID_ARGUMENT',
      `当前题卡包含 ${pending.questions.length} 道子题，请通过 input.answers 按题号逐题提交`,
    );
  }
  const byIndex = new Map(input.answers!.map((a) => [a.questionIndex, a]));
  const answerMatrix: string[][] = [];
  for (let qIdx = 0; qIdx < pending.questions.length; qIdx++) {
    const q = pending.questions[qIdx]!;
    const item = byIndex.get(qIdx);
    if (!item) {
      throw new CliError('INVALID_ARGUMENT', `多题题卡缺少第 ${qIdx + 1} 题的回答`);
    }
    const tokens = item.selectedOptionIds ?? [];
    const other = item.otherText?.trim();
    const picked = [
      ...new Set(tokens.map((tok) => resolveOptionIndex(tok, q.options.length, `q${qIdx}`))),
    ].map((idx) => q.options[idx]!);
    if (other) {
      if (!q.allowOther) {
        throw new CliError('INVALID_ARGUMENT', `第 ${qIdx + 1} 题不支持自由补充文本`);
      }
      picked.push(other);
    }
    if (picked.length === 0) {
      throw new CliError('INVALID_ARGUMENT', `第 ${qIdx + 1} 题至少需要选择一个选项或填写内容`);
    }
    if (!q.multiSelect && picked.length > 1) {
      throw new CliError('INVALID_ARGUMENT', `第 ${qIdx + 1} 题为单选题，只能提交 1 项回答`);
    }
    answerMatrix.push(picked);
  }

  return {
    text: formatHumanAnswerText(answerMatrix),
    question_id: pending.questionId,
    question_answers: answerMatrix,
    ...memberRoute,
  };
}
