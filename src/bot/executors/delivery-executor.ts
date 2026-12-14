/** 模板生成/发布（兼容单智能体与整支指挥官小队）与算力用量账单执行器。 */
import type { BotConversationMode } from '../../transport/bot-gateway-client.js';
import { CliError } from '../../output/exit-codes.js';
import { object, text } from '../../contracts/value.js';
import type { ActionChoiceOption, BotActionRequest, BotFlowReceipt } from '../contracts.js';
import type { PersistedBotFlow } from '../flow-store.js';
import { issueOneTimeChoiceRevision } from '../question-mapper.js';
import { finalizeTargetReceipt, type BotExecutionContext } from '../receipt-builder.js';

function parseVisibilityChoice(req: BotActionRequest): {
  openToOthers?: boolean;
  fromCardSelection: boolean;
} {
  const params = object(req.input?.params);
  if (typeof params.openToOthers === 'boolean') {
    return { openToOthers: params.openToOthers, fromCardSelection: false };
  }
  const market = text(params.market)?.trim().toLowerCase();
  if (market === 'yes' || market === 'public' || market === 'true') {
    return { openToOthers: true, fromCardSelection: false };
  }
  if (market === 'no' || market === 'private' || market === 'false') {
    return { openToOthers: false, fromCardSelection: false };
  }

  const sel = req.input?.selected?.[0]?.trim().toLowerCase();
  if (sel === 'public' || sel === 'opt_0' || sel === '1') {
    return { openToOthers: true, fromCardSelection: true };
  }
  if (sel === 'private' || sel === 'opt_1' || sel === '2') {
    return { openToOthers: false, fromCardSelection: true };
  }
  if (sel) {
    throw new CliError('INVALID_ARGUMENT', `无效的模板可见性选项：${sel}`);
  }
  return { openToOthers: undefined, fromCardSelection: false };
}

export async function executeTemplatePublish(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const target = await ctx.adapter.loadTarget(targetId);
  const live = await ctx.adapter.readConversationSnapshot(
    target,
    mode,
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
    ctx.signal,
  );
  const params = object(req.input?.params);
  const { openToOthers, fromCardSelection } = parseVisibilityChoice(req);

  const options: ActionChoiceOption[] = [
    {
      id: 'public',
      label: '公开到模板市场',
      description: '发布后其他用户可在模板市场发现并使用该模板',
    },
    {
      id: 'private',
      label: '不公开（私有模板）',
      description: '发布后仅当前账号自己可见与管理',
    },
  ];
  const choiceKey = `template.publish:${target.targetId}`;

  const rawTags = params.tags;
  let validatedTags: string[] | undefined;
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags) || rawTags.some((t) => typeof t !== 'string' || !t.trim())) {
      throw new CliError('INVALID_ARGUMENT', '模板标签 tags 必须是非空字符串数组');
    }
    validatedTags = rawTags.map((t) => t.trim());
  }

  if (openToOthers === undefined) {
    // 每次打开可见性卡片均生成独立的一次性 nonce revision，防止取消后重开卡片时迟到的旧请求复放消费新卡
    const linked = await ctx.management.queryLinkedTemplate(target.effectiveBot.botId);
    const revision = issueOneTimeChoiceRevision(choiceKey, options, linked?.version ?? 'none');
    const linkedHint = linked?.publishedRevision
      ? `（检测到已有关联模板 ${linked.templateId} 第 ${linked.publishedRevision} 版，本次将自动更新并递增发布版本）`
      : '（本次将首次创建并正式发布模板）';

    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      activeMembers: live.activeMembers,
      includeSnapshotMessages: false,
      linkedTemplate: linked,
      pendingLocalChoice: {
        key: choiceKey,
        revision,
        targetId: target.targetId,
        ...(linked ? { resourceId: linked.templateId } : {}),
        resourceVersion: linked?.version ?? null,
        items: options.map((o) => ({ id: o.id })),
      },
      summary: `即将把${target.kind === 'group' ? '整支指挥官小队' : '智能体'}「${target.name}」发布为模板${linkedHint}：请选择是否公开到模板市场`,
      overrideActions: [
        {
          id: 'template.publish',
          label: '选择模板可见性并立即发布',
          category: 'distribution',
          requiresUserDecision: true,
          presetInput: {
            params: {
              ...(text(params.changelog) ? { changelog: text(params.changelog) } : {}),
              ...(text(params.category) ? { category: text(params.category) } : {}),
              ...(text(params.name) ? { name: text(params.name) } : {}),
              ...(typeof params.description === 'string' ? { description: params.description } : {}),
              ...(validatedTags !== undefined ? { tags: validatedTags } : {}),
            },
          },
          inputSpec: {
            kind: 'choice',
            prompt: '是否公开到模板市场？',
            revision,
            multiSelect: false,
            allowOther: false,
            options,
          },
        },
        {
          id: 'target.open',
          label: '取消并返回工作台',
          category: 'recovery',
          requiresUserDecision: true,
          inputSpec: { kind: 'none' },
        },
      ],
    });
  }

  let workingFlow = existingFlow;
  let expectedLinkedTemplateId: string | null | undefined;
  let expectedLinkedTemplateVersion: number | null | undefined;
  if (fromCardSelection || req.input?.revision) {
    const consumed = await ctx.flowStore.consumeLocalChoice({
      flowId,
      expectedKeyPrefix: choiceKey,
      expectedTargetId: target.targetId,
      providedRevision: req.input?.revision,
    });
    workingFlow = consumed.updatedFlow;
    expectedLinkedTemplateId = consumed.card.resourceId ?? null;
    expectedLinkedTemplateVersion =
      typeof consumed.card.resourceVersion === 'number' ? consumed.card.resourceVersion : null;
  }

  const published = await ctx.management.publishTemplateFromTarget(target.targetId, openToOthers, {
    changelog: text(params.changelog),
    name: text(params.name),
    description: typeof params.description === 'string' ? params.description : undefined,
    category: text(params.category),
    tags: validatedTags,
    ...(expectedLinkedTemplateVersion !== undefined
      ? {
          expectedLinkedTemplateId,
          expectedLinkedTemplateVersion,
        }
      : {}),
  });

  const visibilityLabel = published.openToOthers ? '公开（已上架模板市场）' : '私有（仅自己可见）';
  const opLabel = published.operation === 'UPDATED' ? '已更新并发布' : '已首次生成并发布';
  const kindLabel = published.templateKind === 'GROUP' ? '指挥官小队模板' : '单智能体模板';

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: workingFlow,
    target,
    mode,
    snapshot: live.snapshot,
    conversationId: live.conversationId,
    conversationMode: mode,
    activeMembers: live.activeMembers,
    includeSnapshotMessages: false,
    linkedTemplate: {
      templateId: published.templateId,
      templateKind: published.templateKind,
      publishedRevision: published.publishedRevision,
      openToOthers: published.openToOthers,
    },
    extraMessages: [
      {
        id: `tpl-published-${published.templateId}-r${published.publishedRevision}`,
        source: 'system_notice',
        role: 'assistant',
        text: `${opLabel}${kindLabel}！\n- 模板 ID：${published.templateId}\n- 发布版本：第 ${published.publishedRevision} 版\n- 可见范围：${visibilityLabel}`,
      },
    ],
    summary: `已${published.openToOthers ? '公开' : '私有'}发布${kindLabel}（ID: ${published.templateId}，第 ${published.publishedRevision} 版）`,
    verification: {
      outcome: 'TEMPLATE_PUBLISHED',
      evidence: published,
    },
  });
}

export async function executeUsageQuery(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const target = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const live = await ctx.adapter.readConversationSnapshot(
    target,
    mode,
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
    ctx.signal,
  );

  if (!target.sessionId) {
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      summary: `「${target.name}」当前暂无算力流水记录`,
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { currency: 'GLOW_TOKEN', bills: { items: [], hasNext: false } },
      },
    });
  }

  const bills = await ctx.management.pageUsageBills(target.sessionId, {
    workspaceId: target.workspaceId,
    scrollId: text(params.scrollId),
  });
  const billObj = object(bills);
  const items = Array.isArray(billObj.items) ? billObj.items : [];
  const sanitizedItems = items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const { relatedEntity: _relatedEntity, sessionId: _sessionId, ...rest } = item as Record<string, unknown>;
    return rest;
  });
  const sanitizedBills = { ...billObj, items: sanitizedItems };

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target,
    mode,
    snapshot: live.snapshot,
    conversationId: live.conversationId,
    conversationMode: mode,
    includeSnapshotMessages: false,
    summary: `已查询「${target.name}」算力流水（本页 ${sanitizedItems.length} 条记录，单位 GLOW_TOKEN）`,
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: {
        workspaceId: target.workspaceId ?? null,
        currency: 'GLOW_TOKEN',
        queriedAt: new Date().toISOString(),
        bills: sanitizedBills,
      },
    },
  });
}
