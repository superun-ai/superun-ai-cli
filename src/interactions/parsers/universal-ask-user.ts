/** 将结构化提问与表单卡片转换为普通对话交互；其余非问卷形态降级为网页处理。@author xiuyu.yi */
import { bind } from '../context.js';
import type { InteractionParser, ParserContext } from '../context.js';
import { ANSWER_JSON_SCHEMA, projectQuestions } from '../questions.js';
import { list, object, text } from '../../contracts/value.js';

export type UniversalAskFormFieldType = 'text' | 'secret' | 'multiline';
export type UniversalAskFormField = {
  label: string;
  type: UniversalAskFormFieldType;
  placeholder: string;
  optional: boolean;
};

const MAX_FORM_FIELDS = 8;

function sanitizeForm(raw: unknown): { title: string; fields: Array<UniversalAskFormField> } | undefined {
  const form = object(raw);
  if (!Object.keys(form).length) return undefined;
  const seen = new Set<string>();
  const fields: Array<UniversalAskFormField> = [];
  for (const entry of list(form.fields)) {
    const field = object(entry);
    const label = text(field.label)?.trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const rawType = text(field.type)?.toLowerCase();
    const type: UniversalAskFormFieldType =
      rawType === 'secret' || rawType === 'multiline' ? rawType : 'text';
    fields.push({
      label,
      type,
      placeholder: text(field.placeholder)?.trim() ?? '',
      optional: field.optional === true,
    });
    if (fields.length === MAX_FORM_FIELDS) break;
  }
  const title = text(form.title)?.trim() ?? '';
  if (!fields.length && !title) return undefined;
  return { title, fields };
}

function unsupportedCard(
  context: ParserContext,
  cardType: string,
  notice: string,
  extra: Record<string, unknown> = {},
) {
  return bind(context, 'UNSUPPORTED', {
    actions: [],
    details: {
      variant: context.item.variant,
      cardType,
      ...extra,
      notice,
    },
  });
}

export const parseUniversalAsk: InteractionParser = (context) => {
  if (!context.current || context.round.status !== 'completed') return undefined;
  const payload = context.item.payload;
  if (payload.malformed === true)
    return unsupportedCard(
      context,
      'malformed',
      '当前提问卡片结构不完整，请到 superun 网页查看或直接发送消息继续。',
    );
  const planChoices = object(payload.planChoices);
  if (Object.keys(planChoices).length)
    return unsupportedCard(
      context,
      'plan_choices',
      '当前方案对比卡片请在 superun 网页选择，完成后再继续查询。',
    );
  const confirm = object(payload.confirm);
  if (Object.keys(confirm).length)
    return unsupportedCard(
      context,
      'confirm',
      '当前开工前方向确认卡片请在 superun 网页确认，完成后再继续查询。',
      { ...(text(confirm.title) ? { title: text(confirm.title) } : {}) },
    );
  const form = sanitizeForm(payload.form);
  if (form) {
    const hasSecret = form.fields.some((field) => field.type === 'secret');
    const requiredLabels = form.fields.filter((field) => !field.optional).map((field) => field.label);
    const schema = form.fields.length
      ? {
          type: 'object',
          required: ['values'],
          additionalProperties: false,
          properties: {
            action: { enum: ['SUBMIT'], default: 'SUBMIT' },
            values: {
              type: 'object',
              ...(requiredLabels.length ? { required: requiredLabels } : {}),
              additionalProperties: { type: 'string' },
            },
          },
        }
      : {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { enum: ['SUBMIT'], default: 'SUBMIT' },
          },
        };
    return bind(context, 'ASK_USER_FORM', {
      actions: ['SUBMIT'],
      details: {
        title: form.title,
        fields: form.fields,
        hasSecret,
        ...(form.fields.length === 0 ? { confirmationOnly: true } : {}),
      },
      schema,
    });
  }
  const questions = projectQuestions(payload.questions, true);
  if (!questions.length)
    return unsupportedCard(
      context,
      'empty_questions',
      '当前提问没有可选择的有效问题，请到 superun 网页查看或直接发送消息继续。',
    );
  return bind(context, 'ASK_USER_MESSAGE', { questions, actions: ['SUBMIT'], schema: ANSWER_JSON_SCHEMA });
};
