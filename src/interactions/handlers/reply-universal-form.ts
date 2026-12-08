/** Universal Ask 表单的回答按固定文本格式发送，敏感字段脱敏展示且不回显。@author xiuyu.yi */
import { list, object, text } from '../../contracts/value.js';
import { CliError } from '../../output/exit-codes.js';
import type { ReplyHandler } from './types.js';
import type { UniversalAskFormField } from '../parsers/universal-ask-user.js';
import { AUTO_TEST_OPERATION_KEY, AUTO_TEST_SOURCE_KEY } from '../../conversation/auto-test.js';
import { CODE_REVIEW_OPERATION_KEY, CODE_REVIEW_SOURCE_KEY } from '../../conversation/code-review.js';

const ASK_USER_FORM_DISPLAY_KEY = 'ask_user_form_display';
const SECRET_MASK = '••••••';

function readFormFields(raw: unknown): Array<UniversalAskFormField> {
  return list(raw)
    .map((entry) => {
      const field = object(entry);
      const label = text(field.label)?.trim();
      if (!label) return undefined;
      const type = field.type === 'secret' || field.type === 'multiline' ? field.type : 'text';
      return {
        label,
        type,
        placeholder: text(field.placeholder)?.trim() ?? '',
        optional: field.optional === true,
      } satisfies UniversalAskFormField;
    })
    .filter((field): field is UniversalAskFormField => !!field);
}

function formatFormAnswers(
  title: string,
  fields: Array<UniversalAskFormField>,
  values: Record<string, string>,
  confirmLabel: string,
): string {
  const lines = title ? [title] : [];
  if (!fields.length) {
    lines.push(confirmLabel);
  } else {
    for (const field of fields) {
      const value = values[field.label] ?? '';
      lines.push(`- ${field.label}:${value ? ` ${value}` : ''}`);
    }
  }
  return lines.join('\n');
}

export const replyUniversalForm: ReplyHandler = async ({ runtime, binding, input }) => {
  const details = object(binding.interaction.details);
  const title = text(details.title)?.trim() ?? '';
  const fields = readFormFields(details.fields);
  const resolvedValues: Record<string, string> = {};

  if (fields.length) {
    if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values))
      throw new CliError('INVALID_ARGUMENT', '表单回答必须提供 values 对象');
    const rawValues = input.values as Record<string, unknown>;
    const allowed = new Set(fields.map((field) => field.label));
    for (const key of Object.keys(rawValues)) {
      if (!allowed.has(key)) throw new CliError('INVALID_ARGUMENT', `表单包含当前提问之外的字段：${key}`);
    }
    for (const field of fields) {
      const raw = rawValues[field.label];
      if (raw !== undefined && typeof raw !== 'string')
        throw new CliError('INVALID_ARGUMENT', `表单字段值必须为字符串：${field.label}`);
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!field.optional && !trimmed)
        throw new CliError('INVALID_ARGUMENT', `请填写必填字段：${field.label}`);
      resolvedValues[field.label] = trimmed;
      if (field.type === 'secret' && trimmed) runtime.output.registerSecret(trimmed);
    }
  } else if (input.values !== undefined) {
    const rawValues = object(input.values);
    if (Object.keys(rawValues).length)
      throw new CliError('INVALID_ARGUMENT', '当前确认卡片不需要填写 values 字段');
  }

  const confirmLabel = runtime.client.config.locale.toLowerCase().startsWith('zh') ? '我已完成' : 'Done';
  const content = formatFormAnswers(title, fields, resolvedValues, confirmLabel);
  const hasSecret = fields.some((field) => field.type === 'secret');
  const displayText = hasSecret
    ? formatFormAnswers(
        title,
        fields,
        Object.fromEntries(
          fields.map((field) => [
            field.label,
            field.type === 'secret' && resolvedValues[field.label]
              ? SECRET_MASK
              : (resolvedValues[field.label] ?? ''),
          ]),
        ),
        confirmLabel,
      )
    : undefined;

  const { autoTest, codeReview } = await runtime.resolveChecks(binding.view);
  const businessParams: Record<string, unknown> = {
    ...(autoTest ? { business_type: autoTest.phase === 'test' ? 'auto_test' : 'casual_chat' } : {}),
    ...(codeReview ? { business_type: 'casual_chat' } : {}),
    ...(displayText ? { [ASK_USER_FORM_DISPLAY_KEY]: displayText } : {}),
  };

  return runtime.command.chat({
    sessionId: binding.round.sessionId,
    content,
    roundExtra: {
      ...(autoTest
        ? {
            [AUTO_TEST_OPERATION_KEY]: autoTest.phase,
            [AUTO_TEST_SOURCE_KEY]: autoTest.sourceMessageId,
          }
        : {}),
      ...(codeReview
        ? {
            [CODE_REVIEW_OPERATION_KEY]: 'repair',
            [CODE_REVIEW_SOURCE_KEY]: codeReview.sourceMessageId,
          }
        : {}),
    },
    ...(Object.keys(businessParams).length ? { businessParams } : {}),
  });
};
