/** 智能体工厂大厅、列表选择、新建（单智能体与指挥官小队自动开场串联）、打开与归档执行器。 */
import { setTimeout as delay } from 'node:timers/promises';
import { isBotId } from '../../api/bot-management-api.js';
import { CliError } from '../../output/exit-codes.js';
import { object, text } from '../../contracts/value.js';
import type {
  ActionChoiceOption,
  BotActionRequest,
  BotFlowReceipt,
  ExecutableBotAction,
} from '../contracts.js';
import type { CreationOpeningPhase, PersistedBotFlow } from '../flow-store.js';
import { scrubInternalTokens } from '../instance/skill-renderer.js';
import {
  buildGroupSetupOpeningDirective,
  buildSetupOpeningDirective,
  commanderRoleLabel,
  defaultOpeningTasks,
} from '../setup-protocol.js';
import { issueOneTimeChoiceRevision } from '../question-mapper.js';
import { buildGuidanceBlock, buildLobbyActions, buildLobbyInstruction } from '../stage-router.js';
import { factoryWorkspaceUrl } from '../target-adapter.js';
import {
  createProgressHandler,
  finalizeTargetReceipt,
  type BotExecutionContext,
} from '../receipt-builder.js';

function parseWorkspaceParam(raw: unknown): string | undefined {
  const val = text(raw)?.trim();
  if (!val) return undefined;
  if (!/^[1-9]\d{0,18}$/.test(val)) {
    throw new CliError('INVALID_ARGUMENT', 'workspaceId 必须是正整数字符串');
  }
  return val;
}

function isDeterministicPreCommitRejection(error: unknown, writeDispatched: boolean): boolean {
  if (!writeDispatched) return true;
  if (!(error instanceof CliError)) return false;
  if (error.code === 'INVALID_ARGUMENT' || error.code === 'AUTH_REQUIRED') return true;
  const httpStatus = Number(error.details.httpStatus);
  return (
    error.code === 'BUSINESS_ERROR' && Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus < 500
  );
}

export async function executeFactoryHome(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow?: PersistedBotFlow,
): Promise<BotFlowReceipt> {
  const [botsPage, groupsPage] = await Promise.all([
    ctx.management.listBots({ pageSize: 50, includeArchived: false }),
    ctx.management.listGroups({ pageSize: 50, includeArchived: false }),
  ]);

  await ctx.flowStore.saveFlow(
    {
      flowId,
      targetKind: 'factory',
      mode: 'setup',
    },
    existingFlow ? { expectedFlowRevision: existingFlow.flowRevision } : {},
  );

  const introLines = [
    '欢迎进入 superun 智能体工厂！在这里你可以：',
    '1. 创建单智能体或组建多智能体指挥官小队；',
    '2. 上传文档绑定知识库、一键开启内置能力插件、上传/下载自定义技能包、配置定时自动任务、查看与接管云电脑；',
    '3. 一键将单智能体或整支指挥官小队发布为公开或私有模板。',
  ];

  const lobbyActions = buildLobbyActions({
    botCount: botsPage.total,
    groupCount: groupsPage.total,
  });
  const homeGuidance = buildGuidanceBlock(lobbyActions, '你可以从这里开始：');

  return {
    flowId,
    target: {
      endpoint: ctx.endpoint,
      kind: 'factory',
    },
    state: 'COMPLETED',
    summary: `智能体工厂大厅（当前账号共有 ${botsPage.total} 个单智能体、${groupsPage.total} 个指挥官小队）`,
    instruction: buildLobbyInstruction('home', homeGuidance.markdown),
    guidance: homeGuidance,
    messages: [
      {
        id: 'factory-welcome',
        source: 'system_notice',
        role: 'assistant',
        text: introLines.join('\n'),
      },
    ],
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: {
        botTotal: botsPage.total,
        groupTotal: groupsPage.total,
      },
    },
    actions: lobbyActions,
  };
}

export async function executeTargetList(
  ctx: BotExecutionContext,
  flowId: string,
  req: BotActionRequest,
  existingFlow?: PersistedBotFlow,
): Promise<BotFlowReceipt> {
  const params = object(req.input?.params);
  const filterKind = text(params.kind) ?? 'all';
  const search = text(params.search) ?? '';
  const includeArchived = params.archived === true;

  const [bots, groups] = await Promise.all([
    filterKind === 'group' ? Promise.resolve([]) : ctx.management.listAllBots({ search, includeArchived }),
    filterKind === 'bot' ? Promise.resolve([]) : ctx.management.listAllGroups({ search, includeArchived }),
  ]);

  const options: ActionChoiceOption[] = [];
  for (const grp of groups) {
    const memberCount = grp.memberBotIds?.length ?? 0;
    const ready = Boolean(grp.instructions?.trim());
    const safeName = scrubInternalTokens(grp.name ?? '') || '未命名指挥官小队';
    const safeDesc = grp.description ? scrubInternalTokens(grp.description).slice(0, 60) : '';
    options.push({
      id: grp.groupId,
      label: `[指挥官小队 · ${memberCount}名成员] ${safeName}`,
      description: `${ready ? '设定已就绪' : '待完善分工'}${safeDesc ? ` — ${safeDesc}` : ''}`,
    });
  }
  for (const bot of bots) {
    const hasInstructionsField = typeof bot.config?.instructions === 'string';
    const ready = hasInstructionsField ? Boolean(bot.config!.instructions!.trim()) : undefined;
    const statusLabel = ready === true ? '设定已就绪' : ready === false ? '待完善职责' : '';
    const rawDesc = bot.config?.description?.trim() || bot.description?.trim() || '';
    const safeDesc = rawDesc ? scrubInternalTokens(rawDesc).slice(0, 60) : '';
    const descParts = [statusLabel, safeDesc].filter(Boolean).join(' — ');
    const safeName = scrubInternalTokens(bot.name || bot.config?.name || '') || '未命名智能体';
    options.push({
      id: bot.botId,
      label: `[单智能体] ${safeName}`,
      description: descParts || '单智能体',
    });
  }

  if (options.length === 0) {
    await ctx.flowStore.saveFlow(
      {
        flowId,
        targetKind: 'factory',
        mode: 'setup',
      },
      existingFlow ? { expectedFlowRevision: existingFlow.flowRevision } : {},
    );
    const emptyLobbyActions = buildLobbyActions({ botCount: 0, groupCount: 0 });
    const emptyGuidance = buildGuidanceBlock(emptyLobbyActions, '你可以从这里开始：');
    return {
      flowId,
      target: { endpoint: ctx.endpoint, kind: 'factory' },
      state: 'COMPLETED',
      summary: includeArchived
        ? '当前没有已归档的智能体或指挥官小队'
        : '当前账号下还没有创建任何智能体或指挥官小队',
      instruction: buildLobbyInstruction('home', emptyGuidance.markdown),
      guidance: emptyGuidance,
      messages: [
        {
          id: 'empty-target-list',
          source: 'system_notice',
          role: 'assistant',
          text: includeArchived
            ? '未查询到已归档记录。'
            : '当前还没有智能体，可以先新建一个单智能体开始对话培养。',
        },
      ],
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { bots: [], groups: [], total: 0 },
      },
      actions: emptyLobbyActions,
    };
  }

  const revision = issueOneTimeChoiceRevision('target.list', options);
  await ctx.flowStore.saveFlow(
    {
      flowId,
      targetKind: 'factory',
      mode: 'setup',
      pendingLocalChoice: {
        key: 'target.list',
        revision,
        items: options.map((o) => ({ id: o.id })),
      },
      pendingLocalChoiceKey: 'target.list',
      pendingLocalChoiceRevision: revision,
    },
    existingFlow ? { expectedFlowRevision: existingFlow.flowRevision } : {},
  );

  const actions: ExecutableBotAction[] = [
    {
      id: 'target.open',
      label: '选择并打开智能体或指挥官工作台',
      description: '输入编号打开对应工作台（绝不默认替你选择最近项）',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: {
        kind: 'choice',
        prompt: '请选择要打开的智能体或指挥官小队：',
        revision,
        multiSelect: false,
        allowOther: false,
        options,
      },
    },
    ...buildLobbyActions({ botCount: bots.length, groupCount: groups.length }),
  ];

  const listGuidance = buildGuidanceBlock(actions, '请选择要打开的对象或新建：');

  return {
    flowId,
    target: { endpoint: ctx.endpoint, kind: 'factory' },
    state: 'COMPLETED',
    summary: `共找到 ${bots.length} 个单智能体、${groups.length} 个指挥官小队`,
    instruction: buildLobbyInstruction('list'),
    guidance: listGuidance,
    messages: [],
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: {
        bots: bots.map((b) => ({
          botId: b.botId,
          name: b.name || b.config?.name || b.botId,
          ...(typeof b.config?.instructions === 'string'
            ? { ready: Boolean(b.config.instructions.trim()) }
            : {}),
          workspaceId: b.workspaceId ?? null,
        })),
        groups: groups.map((g) => ({
          groupId: g.groupId,
          name: g.name || g.groupId,
          leaderBotId: g.leaderBotId,
          memberCount: g.memberBotIds?.length ?? 0,
          ready: Boolean(g.instructions?.trim()),
          workspaceId: g.workspaceId ?? null,
        })),
      },
    },
    actions,
  };
}

function parseRawTokens(selectedTokens: string[] | undefined, paramMembers: unknown): string[] {
  const fromParams = Array.isArray(paramMembers)
    ? paramMembers.filter((v): v is string => typeof v === 'string').map((s) => s.trim())
    : typeof paramMembers === 'string'
      ? paramMembers
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  return [...fromParams, ...(selectedTokens ?? [])].filter(Boolean);
}

function resolveMemberSelections(
  rawTokens: string[],
  orderedBotIds: string[],
  liveAvailableIds: Set<string>,
): string[] {
  const resolved: string[] = [];
  for (const tok of rawTokens) {
    if (isBotId(tok)) {
      if (!liveAvailableIds.has(tok)) {
        throw new CliError('INVALID_ARGUMENT', `成员智能体 ${tok} 不存在或已归档`);
      }
      resolved.push(tok);
    } else if (/^opt_\d+$/.test(tok)) {
      const idx = Number(tok.slice(4));
      const mapped = orderedBotIds[idx];
      if (!mapped || !liveAvailableIds.has(mapped)) {
        throw new CliError('INVALID_ARGUMENT', `成员选项超出有效范围或目标已变更：${tok}`);
      }
      resolved.push(mapped);
    } else if (/^[1-9]\d*$/.test(tok)) {
      const idx = Number(tok) - 1;
      const mapped = orderedBotIds[idx];
      if (!mapped || !liveAvailableIds.has(mapped)) {
        throw new CliError('INVALID_ARGUMENT', `成员编号超出有效范围或目标已变更：${tok}`);
      }
      resolved.push(mapped);
    } else {
      throw new CliError('INVALID_ARGUMENT', `无效的成员智能体标识：${tok}`);
    }
  }
  return [...new Set(resolved)];
}

export async function executeTargetCreate(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const params = object(req.input?.params);
  const kind: 'bot' | 'group' =
    params.kind === 'group' || params.memberBotIds !== undefined ? 'group' : 'bot';
  const name = (text(params.name) ?? req.input?.text ?? '').trim();
  const workspaceId = parseWorkspaceParam(params.workspaceId) ?? existingFlow?.workspaceId ?? undefined;
  const explicitRequestId = text(params.requestId)?.trim();
  const description = text(params.description)?.trim();
  let workingFlow = existingFlow;

  // 小队创建前置：先确保账号下有可选单智能体并选定成员
  if (kind === 'group') {
    const rawTokens = parseRawTokens(req.input?.selected, params.memberBotIds);
    const allExplicitBotIds =
      rawTokens.length > 0 && rawTokens.every((tok) => isBotId(tok)) && !req.input?.revision;

    let liveAvailableSet: Set<string>;
    let orderedCandidateIds: string[];

    if (allExplicitBotIds && name) {
      // 调用方已显式传入全部 bot_... 成员 ID：按 ID 点查校验存在与未归档，无需全量拉取列表
      const checked = await Promise.all(rawTokens.map((id) => ctx.management.getBot(id)));
      for (const b of checked) {
        if (b.archived) {
          throw new CliError('INVALID_ARGUMENT', `成员智能体 ${b.botId} 已归档，不能加入新小队`);
        }
      }
      orderedCandidateIds = checked.map((b) => b.botId);
      liveAvailableSet = new Set(orderedCandidateIds);
    } else {
      const bots = await ctx.management.listAllBots({ includeArchived: false });
      if (bots.length === 0) {
        await ctx.flowStore.saveFlow(
          {
            flowId,
            workspaceId: workspaceId ?? null,
            targetKind: 'factory',
            mode: 'setup',
          },
          workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
        );
        return {
          flowId,
          target: { endpoint: ctx.endpoint, workspaceId: workspaceId ?? null, kind: 'factory' },
          state: 'WAITING_INPUT',
          summary: '当前账号下还没有单智能体，组建指挥官小队至少需要 1 个成员智能体',
          instruction: buildLobbyInstruction('create_text'),
          messages: [
            {
              id: 'group-needs-first-bot',
              source: 'system_notice',
              role: 'assistant',
              text: '组建多智能体指挥官小队至少需要勾选 1 个单智能体作为队员。当前账号下还没有单智能体，请先输入名称创建第 1 个单智能体：',
            },
          ],
          actions: [
            {
              id: 'target.create',
              label: '先创建第 1 个单智能体',
              description: '创建完成后即可将它拉入指挥官小队',
              category: 'primary',
              requiresUserDecision: true,
              presetInput: { params: { kind: 'bot', ...(workspaceId ? { workspaceId } : {}) } },
              inputSpec: {
                kind: 'text',
                prompt: '请输入第 1 个单智能体的名称',
              },
            },
          ],
        };
      }

      if (!name) {
        await ctx.flowStore.saveFlow(
          {
            flowId,
            workspaceId: workspaceId ?? null,
            targetKind: 'factory',
            mode: 'setup',
          },
          workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
        );
        return {
          flowId,
          target: { endpoint: ctx.endpoint, workspaceId: workspaceId ?? null, kind: 'factory' },
          state: 'WAITING_INPUT',
          summary: '请输入要新建的指挥官小队名称',
          instruction: buildLobbyInstruction('create_text'),
          messages: [],
          actions: [
            {
              id: 'target.create',
              label: '输入指挥官小队名称',
              category: 'primary',
              requiresUserDecision: true,
              presetInput: { params: { kind: 'group', ...(workspaceId ? { workspaceId } : {}) } },
              inputSpec: { kind: 'text', prompt: '请输入指挥官小队的名称（例如“内容增长小队”）' },
            },
          ],
        };
      }

      const liveIds = bots.map((b) => b.botId);
      liveAvailableSet = new Set(liveIds);
      const memberOptions: ActionChoiceOption[] = bots.map((b) => {
        const safeName = scrubInternalTokens(b.name || b.config?.name || '') || '未命名智能体';
        const safeDesc = scrubInternalTokens(b.config?.description || b.description || '') || '单智能体';
        return {
          id: b.botId,
          label: safeName,
          description: safeDesc,
        };
      });
      const choiceKey = `group.create.members:${name}`;

      if (rawTokens.length === 0) {
        const cardRevision = issueOneTimeChoiceRevision(choiceKey, memberOptions);
        await ctx.flowStore.saveFlow(
          {
            flowId,
            workspaceId: workspaceId ?? null,
            targetKind: 'factory',
            mode: 'setup',
            pendingLocalChoice: {
              key: choiceKey,
              revision: cardRevision,
              items: memberOptions.map((o) => ({ id: o.id })),
            },
            pendingLocalChoiceKey: choiceKey,
            pendingLocalChoiceRevision: cardRevision,
          },
          workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
        );
        return {
          flowId,
          target: { endpoint: ctx.endpoint, workspaceId: workspaceId ?? null, kind: 'factory' },
          state: 'WAITING_INPUT',
          summary: `正在组建指挥官小队「${name}」：请勾选要加入小队的成员智能体（可多选）`,
          instruction: buildLobbyInstruction('create_choice'),
          messages: [],
          actions: [
            {
              id: 'target.create',
              label: `选择加入「${name}」的成员智能体`,
              description: '支持多选（在终端可输入逗号分隔编号如 1,2）',
              category: 'primary',
              requiresUserDecision: true,
              presetInput: {
                params: {
                  kind: 'group',
                  name,
                  ...(description ? { description } : {}),
                  ...(workspaceId ? { workspaceId } : {}),
                },
              },
              inputSpec: {
                kind: 'choice',
                prompt: `请勾选加入指挥官小队「${name}」的成员智能体（至少 1 个）：`,
                revision: cardRevision,
                multiSelect: true,
                allowOther: false,
                options: memberOptions,
              },
            },
          ],
        };
      }

      const consumed = await ctx.flowStore.consumeLocalChoice({
        flowId,
        expectedKeyPrefix: choiceKey,
        providedRevision: req.input?.revision,
      });
      workingFlow = consumed.updatedFlow;
      const cardIds = (consumed.card.items ?? []).map((i) => i.id);
      if (cardIds.length !== liveIds.length || cardIds.some((id, idx) => id !== liveIds[idx])) {
        throw new CliError('STALE_INTERACTION', '候选成员列表已发生变化，请重新获取最新成员选项后再提交选择');
      }
      orderedCandidateIds = cardIds;
    }

    if (!name) {
      await ctx.flowStore.saveFlow(
        {
          flowId,
          workspaceId: workspaceId ?? null,
          targetKind: 'factory',
          mode: 'setup',
        },
        workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
      );
      return {
        flowId,
        target: { endpoint: ctx.endpoint, workspaceId: workspaceId ?? null, kind: 'factory' },
        state: 'WAITING_INPUT',
        summary: '请输入要新建的指挥官小队名称',
        instruction: buildLobbyInstruction('create_text'),
        messages: [],
        actions: [
          {
            id: 'target.create',
            label: '输入指挥官小队名称',
            category: 'primary',
            requiresUserDecision: true,
            presetInput: { params: { kind: 'group', ...(workspaceId ? { workspaceId } : {}) } },
            inputSpec: { kind: 'text', prompt: '请输入指挥官小队的名称（例如“内容增长小队”）' },
          },
        ],
      };
    }

    const memberBotIds = resolveMemberSelections(rawTokens, orderedCandidateIds, liveAvailableSet);

    await ctx.gateway.assertFactoryRuntimeSupported('group', ctx.signal);

    const lock = await ctx.flowStore.beginCreation('group', name, {
      workspaceId: workspaceId ?? null,
      explicitRequestId,
    });

    if (lock.alreadyCreatedTargetId) {
      return completeCreatedTargetOpening(ctx, {
        flowId,
        existingFlow: workingFlow,
        kind: 'group',
        targetId: lock.alreadyCreatedTargetId,
        fallbackName: name,
        fallbackWorkspaceId: workspaceId ?? null,
        lockKey: lock.lockKey,
        lockRevision: lock.revision,
        alreadyResolvedInLock: true,
        openingPhase: lock.openingPhase,
        openingConversationId: lock.openingConversationId,
        openingMessageId: lock.openingMessageId,
        openingPreSendEventId: lock.openingPreSendEventId,
        timeoutSeconds: req.waitTimeoutSeconds,
      });
    }

    let createdGroupId: string;
    let writeDispatched = false;
    try {
      await ctx.flowStore.markCreationWriteDispatched(lock.lockKey, lock.revision);
      writeDispatched = true;
      const createdGroup = await ctx.management.createGroup({
        name,
        description,
        memberBotIds,
        workspaceId,
        requestId: lock.requestId,
      });
      createdGroupId = createdGroup.groupId;
    } catch (error) {
      if (isDeterministicPreCommitRejection(error, writeDispatched)) {
        await ctx.flowStore.abortCreationDeterministic(lock.lockKey, lock.revision).catch(() => undefined);
      } else {
        await ctx.flowStore
          .finishCreation(lock.lockKey, lock.revision, 'CREATE_UNKNOWN')
          .catch(() => undefined);
      }
      throw error;
    }

    return completeCreatedTargetOpening(ctx, {
      flowId,
      existingFlow: workingFlow,
      kind: 'group',
      targetId: createdGroupId,
      fallbackName: name,
      fallbackWorkspaceId: workspaceId ?? null,
      lockKey: lock.lockKey,
      lockRevision: lock.revision,
      alreadyResolvedInLock: false,
      openingPhase: lock.openingPhase,
      openingConversationId: lock.openingConversationId,
      openingMessageId: lock.openingMessageId,
      openingPreSendEventId: lock.openingPreSendEventId,
      timeoutSeconds: req.waitTimeoutSeconds,
    });
  }

  // 单智能体创建
  if (!name) {
    await ctx.flowStore.saveFlow(
      {
        flowId,
        workspaceId: workspaceId ?? null,
        targetKind: 'factory',
        mode: 'setup',
      },
      workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
    );
    const starterHint = defaultOpeningTasks(ctx.locale)
      .map((t, idx) => `${idx + 1}. ${t.title}（${t.description}）`)
      .join('；');
    return {
      flowId,
      target: { endpoint: ctx.endpoint, workspaceId: workspaceId ?? null, kind: 'factory' },
      state: 'WAITING_INPUT',
      summary: '请输入要新建的单智能体名称',
      instruction: buildLobbyInstruction('create_text'),
      messages: [
        {
          id: 'bot-create-directions',
          source: 'system_notice',
          role: 'assistant',
          text: `常见培养方向参考：${starterHint}`,
        },
      ],
      actions: [
        {
          id: 'target.create',
          label: '输入单智能体名称并创建',
          category: 'primary',
          requiresUserDecision: true,
          presetInput: { params: { kind: 'bot', ...(workspaceId ? { workspaceId } : {}) } },
          inputSpec: {
            kind: 'text',
            prompt: '请输入智能体名称（例如“电商客服质检员”或“周报整理助手”）',
          },
        },
      ],
    };
  }

  await ctx.gateway.assertFactoryRuntimeSupported('bot', ctx.signal);

  const lock = await ctx.flowStore.beginCreation('bot', name, {
    workspaceId: workspaceId ?? null,
    explicitRequestId,
  });

  if (lock.alreadyCreatedTargetId) {
    return completeCreatedTargetOpening(ctx, {
      flowId,
      existingFlow: workingFlow,
      kind: 'bot',
      targetId: lock.alreadyCreatedTargetId,
      fallbackName: name,
      fallbackWorkspaceId: workspaceId ?? null,
      lockKey: lock.lockKey,
      lockRevision: lock.revision,
      alreadyResolvedInLock: true,
      openingPhase: lock.openingPhase,
      openingConversationId: lock.openingConversationId,
      openingMessageId: lock.openingMessageId,
      openingPreSendEventId: lock.openingPreSendEventId,
      timeoutSeconds: req.waitTimeoutSeconds,
    });
  }

  let createdBotId: string;
  let writeDispatched = false;
  try {
    await ctx.flowStore.markCreationWriteDispatched(lock.lockKey, lock.revision);
    writeDispatched = true;
    const createdBot = await ctx.management.createBot({
      name,
      workspaceId,
      requestId: lock.requestId,
    });
    createdBotId = createdBot.botId;
  } catch (error) {
    if (isDeterministicPreCommitRejection(error, writeDispatched)) {
      await ctx.flowStore.abortCreationDeterministic(lock.lockKey, lock.revision).catch(() => undefined);
    } else {
      await ctx.flowStore
        .finishCreation(lock.lockKey, lock.revision, 'CREATE_UNKNOWN')
        .catch(() => undefined);
    }
    throw error;
  }

  return completeCreatedTargetOpening(ctx, {
    flowId,
    existingFlow: workingFlow,
    kind: 'bot',
    targetId: createdBotId,
    fallbackName: name,
    fallbackWorkspaceId: workspaceId ?? null,
    lockKey: lock.lockKey,
    lockRevision: lock.revision,
    alreadyResolvedInLock: false,
    openingPhase: lock.openingPhase,
    openingConversationId: lock.openingConversationId,
    openingMessageId: lock.openingMessageId,
    openingPreSendEventId: lock.openingPreSendEventId,
    timeoutSeconds: req.waitTimeoutSeconds,
  });
}

/**
 * 从拿到服务端创建成功的 targetId 起，统一兜住本地落盘（finishCreation / saveFlow）、详情加载与开场阶段推进：
 * - 即使本地状态目录权限/IO 失败，也必定返回包含 targetId、flowId 和 retryable: false 的回执，并明确标注本地状态是否保存成功；
 * - 按 NOT_SENT -> ACCEPTED -> COMPLETED 三态推进开场，快照读取失败时保留原阶段，既不重复发送开场也不因空会话 CID 漏发开场。
 */
async function completeCreatedTargetOpening(
  ctx: BotExecutionContext,
  options: {
    flowId: string;
    existingFlow: PersistedBotFlow | undefined;
    kind: 'bot' | 'group';
    targetId: string;
    fallbackName: string;
    fallbackWorkspaceId: string | null;
    lockKey: string;
    lockRevision: string;
    alreadyResolvedInLock: boolean;
    openingPhase: CreationOpeningPhase;
    openingConversationId?: string;
    openingMessageId?: string;
    openingPreSendEventId?: string;
    timeoutSeconds?: number;
  },
): Promise<BotFlowReceipt> {
  const {
    flowId,
    existingFlow,
    kind,
    targetId,
    fallbackName,
    fallbackWorkspaceId,
    lockKey,
    lockRevision,
    timeoutSeconds,
  } = options;

  let localStatePersisted = false;
  let currentOpeningPhase: CreationOpeningPhase = options.openingPhase;
  let openingCid = options.openingConversationId;
  let openingMsgId = options.openingMessageId;
  let openingPreSendId = options.openingPreSendEventId;
  let savedFlow: PersistedBotFlow | undefined = existingFlow;
  let loadedName = fallbackName;
  let loadedWorkspaceId: string | null = fallbackWorkspaceId;
  let leaderBotId: string | undefined;

  try {
    if (!options.alreadyResolvedInLock) {
      await ctx.flowStore.finishCreation(lockKey, lockRevision, 'RESOLVED', targetId);
    }
    savedFlow = await ctx.flowStore.saveFlow(
      {
        flowId,
        workspaceId: fallbackWorkspaceId,
        targetKind: kind,
        targetId,
        mode: 'setup',
        instanceSyncIntent: {
          policy: 'ENSURE_READY',
          targetId,
          originAction: 'target.create',
        },
        ...(openingCid ? { setupConversationId: openingCid } : {}),
        ...(currentOpeningPhase === 'ACCEPTED' && (openingMsgId || openingPreSendId)
          ? {
              activeTurn: {
                mode: 'setup',
                ...(openingCid ? { conversationId: openingCid } : {}),
                ...(openingMsgId ? { sentMessageId: openingMsgId } : {}),
                ...(openingPreSendId ? { preSendLastEventId: openingPreSendId } : {}),
              },
            }
          : {}),
      },
      existingFlow ? { expectedFlowRevision: existingFlow.flowRevision } : {},
    );
    localStatePersisted = true;

    const loaded = await ctx.adapter.loadTarget(targetId);
    loadedName = loaded.name;
    loadedWorkspaceId = loaded.workspaceId ?? fallbackWorkspaceId;
    leaderBotId = loaded.kind === 'group' ? loaded.leaderBotId : undefined;

    // 按实际 targetId 独占抢占或读取首轮开场状态，杜绝并发相同 requestId 重放发送两次开场
    let claim = await ctx.flowStore.claimTargetOpening(targetId, {
      phase: currentOpeningPhase,
      conversationId: openingCid,
      messageId: openingMsgId,
      preSendEventId: openingPreSendId,
    });

    if (claim.role === 'IN_FLIGHT') {
      const waitBudgetMs = Math.max(1500, Math.min(30_000, (timeoutSeconds ?? 30) * 1000));
      const deadline = Date.now() + waitBudgetMs;
      while (claim.role === 'IN_FLIGHT' && Date.now() < deadline && !ctx.signal.aborted) {
        await delay(80, undefined, { signal: ctx.signal }).catch(() => undefined);
        const latestClaim = await ctx.flowStore.readTargetOpening(targetId);
        if (!latestClaim) break;
        if (latestClaim.phase === 'COMPLETED' || latestClaim.phase === 'ACCEPTED') {
          claim = {
            role: latestClaim.phase,
            conversationId: latestClaim.conversationId,
            messageId: latestClaim.messageId,
            preSendEventId: latestClaim.preSendEventId,
          };
          break;
        }
        if (latestClaim.phase === 'NOT_SENT') {
          claim = await ctx.flowStore.claimTargetOpening(targetId);
          break;
        }
      }
      if (claim.role === 'IN_FLIGHT') {
        const liveSnap = await ctx.adapter.readConversationSnapshot(
          loaded,
          'setup',
          claim.conversationId ?? openingCid,
          ctx.signal,
          { includeLegacyFallback: false },
        );
        return finalizeTargetReceipt(ctx, {
          flowId,
          existingFlow: savedFlow,
          target: loaded,
          mode: 'setup',
          snapshot:
            liveSnap.snapshot.messages.length > 0 || liveSnap.snapshot.pendingInteraction
              ? liveSnap.snapshot
              : {
                  ...liveSnap.snapshot,
                  state: 'RUNNING',
                  runtimeStatus: 'running',
                  sessionStatus: 'running',
                },
          conversationId: liveSnap.conversationId ?? claim.conversationId ?? openingCid,
          activeMembers: liveSnap.activeMembers,
          onlyCurrentTurnMessages: false,
          fetchDistributionMeta: true,
        });
      }
    }

    if (claim.role === 'COMPLETED') {
      currentOpeningPhase = 'COMPLETED';
      openingCid = claim.conversationId ?? openingCid;
      openingMsgId = claim.messageId ?? openingMsgId;
      openingPreSendId = claim.preSendEventId ?? openingPreSendId;
    } else if (claim.role === 'ACCEPTED') {
      currentOpeningPhase = 'ACCEPTED';
      openingCid = claim.conversationId ?? openingCid;
      openingMsgId = claim.messageId ?? openingMsgId;
      openingPreSendId = claim.preSendEventId ?? openingPreSendId;
    }

    const activeClaimId = claim.role === 'CLAIMED' ? claim.claimId : undefined;

    // 阶段 1：已完成开场，直接打开当前快照，绝不重发开场指令
    if (currentOpeningPhase === 'COMPLETED') {
      const current = await ctx.adapter.readConversationSnapshot(loaded, 'setup', openingCid, ctx.signal, {
        includeLegacyFallback: false,
      });
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow: savedFlow,
        target: loaded,
        mode: 'setup',
        snapshot: current.snapshot,
        conversationId: current.conversationId,
        activeMembers: current.activeMembers,
        onlyCurrentTurnMessages: false,
        fetchDistributionMeta: true,
      });
    }

    // 阶段 2：开场请求已被远端受理，按原消息锚点续等，绝不重发开场指令
    if (currentOpeningPhase === 'ACCEPTED') {
      const waited = await ctx.adapter.waitTurn(loaded, {
        mode: 'setup',
        conversationId: openingCid,
        ...(openingMsgId || openingPreSendId
          ? {
              turnAnchor: {
                ...(openingPreSendId ? { preSendLastEventId: openingPreSendId } : {}),
                ...(openingMsgId ? { sentMessageId: openingMsgId } : {}),
              },
            }
          : {}),
        timeoutSeconds,
        onProgress: createProgressHandler(ctx, loaded.targetId, 'setup', openingCid),
        signal: ctx.signal,
      });
      if (
        waited.snapshot.state !== 'RUNNING' &&
        waited.snapshot.state !== 'UNKNOWN' &&
        waited.snapshot.state !== 'FAILED'
      ) {
        currentOpeningPhase = 'COMPLETED';
        await ctx.flowStore
          .advanceTargetOpening(targetId, activeClaimId, {
            phase: 'COMPLETED',
            conversationId: waited.conversationId ?? openingCid,
            messageId: openingMsgId,
            preSendEventId: openingPreSendId,
          })
          .catch(() => undefined);
        await ctx.flowStore
          .updateCreationOpeningState(lockKey, lockRevision, {
            openingPhase: 'COMPLETED',
            openingConversationId: waited.conversationId ?? openingCid,
            openingMessageId: openingMsgId,
            openingPreSendEventId: openingPreSendId,
          })
          .catch(() => undefined);
      }
      const openingStillRunning = waited.snapshot.state === 'RUNNING' || waited.snapshot.state === 'UNKNOWN';
      let configReadbackVerified = true;
      const refreshed = await ctx.adapter.loadTarget(loaded.targetId).catch(() => {
        configReadbackVerified = false;
        return loaded;
      });
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow: savedFlow,
        target: refreshed,
        mode: 'setup',
        snapshot: waited.snapshot,
        conversationId: waited.conversationId ?? openingCid,
        activeTurn: openingStillRunning ? savedFlow?.activeTurn : null,
        activeMembers: waited.activeMembers,
        onlyCurrentTurnMessages: false,
        ...(!configReadbackVerified && !openingStillRunning && waited.snapshot.state !== 'FAILED'
          ? {
              summary: `[${loaded.kind === 'group' ? '指挥官小队' : '智能体'} · ${loaded.name} | 设定调教模式] 开场处理已结束（注意：最新配置回读失败，请执行 target.open 核对设定版本）`,
              verification: {
                outcome: 'QUERY_RESULT',
                evidence: { configReadbackVerified: false },
              },
            }
          : {}),
      });
    }

    // 阶段 3：CLAIMED（抢占到发送权）—— 若为幂等重放/恢复，先读取快照核实远端是否已有开场事件（仅凭空 CID 不跳过开场）
    if (options.alreadyResolvedInLock) {
      const check = await ctx.adapter.readConversationSnapshot(loaded, 'setup', undefined, ctx.signal, {
        includeLegacyFallback: false,
      });
      if (
        check.snapshot.messages.length > 0 ||
        check.snapshot.pendingInteraction !== null ||
        check.snapshot.state === 'RUNNING'
      ) {
        const nextPhase: 'ACCEPTED' | 'COMPLETED' =
          check.snapshot.state === 'RUNNING' ? 'ACCEPTED' : 'COMPLETED';
        currentOpeningPhase = nextPhase;
        await ctx.flowStore
          .advanceTargetOpening(targetId, activeClaimId, {
            phase: nextPhase,
            conversationId: check.conversationId,
          })
          .catch(() => undefined);
        await ctx.flowStore
          .updateCreationOpeningState(lockKey, lockRevision, {
            openingPhase: nextPhase,
            openingConversationId: check.conversationId,
          })
          .catch(() => undefined);
        return finalizeTargetReceipt(ctx, {
          flowId,
          existingFlow: savedFlow,
          target: loaded,
          mode: 'setup',
          snapshot: check.snapshot,
          conversationId: check.conversationId,
          activeMembers: check.activeMembers,
          onlyCurrentTurnMessages: false,
          fetchDistributionMeta: true,
        });
      }
    }

    const directive =
      loaded.kind === 'group'
        ? buildGroupSetupOpeningDirective({
            groupName: loaded.name,
            roleLabel: commanderRoleLabel(ctx.locale),
            language: ctx.locale,
            members: loaded.members.map((m) => ({
              id: m.botId,
              name: m.name,
              description: m.description,
            })),
          })
        : buildSetupOpeningDirective({
            language: ctx.locale,
            defaultTasks: defaultOpeningTasks(ctx.locale),
          });

    const baselineVersion = loaded.kind === 'group' ? loaded.group.version : loaded.effectiveBot.version;

    let result;
    let remoteOpeningAccepted = false;
    try {
      result = await ctx.adapter.sendPayloadAndWait(loaded, {
        mode: 'setup',
        payload: { text: directive },
        isInitialOpening: true,
        timeoutSeconds,
        onMessageAccepted: async (anchor) => {
          remoteOpeningAccepted = true;
          currentOpeningPhase = 'ACCEPTED';
          openingCid = anchor.conversationId;
          openingMsgId = anchor.sentMessageId;
          openingPreSendId = anchor.preSendLastEventId;
          await ctx.flowStore
            .advanceTargetOpening(targetId, activeClaimId, {
              phase: 'ACCEPTED',
              conversationId: anchor.conversationId,
              messageId: anchor.sentMessageId,
              preSendEventId: anchor.preSendLastEventId,
            })
            .catch(() => undefined);
          await ctx.flowStore
            .updateCreationOpeningState(lockKey, lockRevision, {
              openingPhase: 'ACCEPTED',
              openingConversationId: anchor.conversationId,
              openingMessageId: anchor.sentMessageId,
              openingPreSendEventId: anchor.preSendLastEventId,
            })
            .catch(() => undefined);
          savedFlow = await ctx.flowStore.saveFlow(
            {
              flowId,
              workspaceId: loadedWorkspaceId,
              targetKind: loaded.kind,
              targetId: loaded.targetId,
              mode: 'setup',
              instanceSyncIntent: {
                policy: 'ENSURE_READY',
                targetId: loaded.targetId,
                originAction: 'target.create',
              },
              ...(anchor.conversationId ? { setupConversationId: anchor.conversationId } : {}),
              activeTurn: {
                mode: 'setup',
                ...(anchor.conversationId ? { conversationId: anchor.conversationId } : {}),
                ...(anchor.sentMessageId ? { sentMessageId: anchor.sentMessageId } : {}),
                ...(anchor.preSendLastEventId ? { preSendLastEventId: anchor.preSendLastEventId } : {}),
                ...(typeof baselineVersion === 'number' ? { baselineConfigVersion: baselineVersion } : {}),
              },
            },
            savedFlow ? { expectedFlowRevision: savedFlow.flowRevision } : {},
          );
        },
        onProgress: createProgressHandler(ctx, loaded.targetId, 'setup'),
        signal: ctx.signal,
      });
    } catch (sendErr) {
      if (
        activeClaimId &&
        !remoteOpeningAccepted &&
        sendErr instanceof CliError &&
        sendErr.code !== 'OUTCOME_UNKNOWN'
      ) {
        await ctx.flowStore.releaseTargetOpeningBeforeSend(targetId, activeClaimId).catch(() => undefined);
      }
      throw sendErr;
    }

    if (
      result.snapshot.state !== 'RUNNING' &&
      result.snapshot.state !== 'UNKNOWN' &&
      result.snapshot.state !== 'FAILED'
    ) {
      currentOpeningPhase = 'COMPLETED';
      await ctx.flowStore
        .advanceTargetOpening(targetId, activeClaimId, {
          phase: 'COMPLETED',
          conversationId: result.conversationId ?? openingCid,
          messageId: result.sentMessageId ?? openingMsgId,
          preSendEventId: openingPreSendId,
        })
        .catch(() => undefined);
      await ctx.flowStore
        .updateCreationOpeningState(lockKey, lockRevision, {
          openingPhase: 'COMPLETED',
          openingConversationId: result.conversationId ?? openingCid,
          openingMessageId: result.sentMessageId ?? openingMsgId,
          openingPreSendEventId: openingPreSendId,
        })
        .catch(() => undefined);
    }

    const createOpeningRunning = result.snapshot.state === 'RUNNING' || result.snapshot.state === 'UNKNOWN';
    let configReadbackVerified = true;
    const refreshed = await ctx.adapter.loadTarget(loaded.targetId).catch(() => {
      configReadbackVerified = false;
      return loaded;
    });
    const readbackSuffix =
      !configReadbackVerified && !createOpeningRunning && result.snapshot.state !== 'FAILED'
        ? '（注意：最新配置回读失败，请执行 target.open 核对设定版本）'
        : '';
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: savedFlow,
      target: refreshed,
      mode: 'setup',
      snapshot: result.snapshot,
      conversationId: result.conversationId,
      activeTurn: createOpeningRunning ? savedFlow?.activeTurn : null,
      activeMembers: result.activeMembers,
      onlyCurrentTurnMessages: false,
      summary:
        result.snapshot.state === 'WAITING_INPUT' && result.snapshot.pendingInteraction
          ? `已创建${loaded.kind === 'group' ? '指挥官小队' : '智能体'}「${loaded.name}」，请回答首轮开场问题${readbackSuffix}`
          : `已创建${loaded.kind === 'group' ? '指挥官小队' : '智能体'}「${loaded.name}」${readbackSuffix}`,
      ...(!configReadbackVerified && !createOpeningRunning && result.snapshot.state !== 'FAILED'
        ? {
            verification: {
              outcome: 'QUERY_RESULT',
              evidence: { configReadbackVerified: false },
            },
          }
        : {}),
    });
  } catch (error) {
    const rawReason = error instanceof Error ? error.message : '初始化开场对话未完成';
    const reason = scrubInternalTokens(rawReason) || '初始化开场对话未完成';
    const persistHint = localStatePersisted
      ? ''
      : '（注意：本地恢复记录落盘失败，后续请直接显式传入 targetId 恢复操作）';
    const recoveryActions: ExecutableBotAction[] =
      currentOpeningPhase === 'ACCEPTED'
        ? [
            {
              id: 'turn.wait',
              label: '继续等待开场提问完成',
              description: '开场请求已受理，复用同一对象继续读取开场状态',
              category: 'recovery',
              requiresUserDecision: false,
              inputSpec: { kind: 'none' },
            },
            {
              id: 'setup.send',
              label: '直接发送第一句设定要求',
              description: '跳过开场等待，直接告诉它工作目标',
              category: 'primary',
              requiresUserDecision: true,
              inputSpec: { kind: 'text', prompt: '请输入它的工作职责与要求', allowFiles: true },
            },
          ]
        : [
            {
              id: 'target.open',
              label: '打开刚创建的工作台核对状态',
              description: '对象已创建成功，重新读取详情并进入工作台',
              category: 'recovery',
              requiresUserDecision: false,
              presetInput: { params: { targetId } },
              inputSpec: { kind: 'none' },
            },
            {
              id: 'setup.send',
              label: '直接发送第一句设定要求',
              description: '直接向刚创建的对象发送第一条工作职责描述',
              category: 'primary',
              requiresUserDecision: true,
              inputSpec: { kind: 'text', prompt: '请输入它的工作职责与要求', allowFiles: true },
            },
          ];

    return {
      flowId,
      target: {
        endpoint: ctx.endpoint,
        workspaceId: loadedWorkspaceId,
        kind,
        id: targetId,
        name: loadedName,
        ...(leaderBotId ? { leaderBotId } : {}),
        mode: 'setup',
        ...(openingCid ? { conversationId: openingCid } : {}),
        workspaceUrl: factoryWorkspaceUrl(ctx.endpoint, kind, targetId),
      },
      state: 'UNKNOWN',
      summary: `${kind === 'group' ? '指挥官小队' : '智能体'}「${loadedName}」已创建成功（严禁重复创建），后续步骤中断：${reason}${persistHint}`,
      instruction: buildLobbyInstruction('recovery_unknown'),
      messages: [],
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: {
          targetId,
          openingPhase: currentOpeningPhase,
          localStatePersisted,
        },
      },
      actions: recoveryActions,
      error: {
        code: error instanceof CliError ? error.code : 'OPENING_INCOMPLETE',
        message: `${reason}${persistHint}`,
        writeOutcomeDeterministic: true,
        retryable: false,
      },
    };
  }
}

export async function executeTargetOpen(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: 'setup' | 'trial' = 'setup',
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  const sameTarget = existingFlow?.targetId === targetId;
  const explicitCid = sameTarget
    ? mode === 'trial'
      ? existingFlow?.trialConversationId
      : existingFlow?.setupConversationId
    : undefined;
  const current = await ctx.adapter.readConversationSnapshot(loaded, mode, explicitCid, ctx.signal);
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: loaded,
    mode,
    snapshot: current.snapshot,
    conversationId: current.conversationId,
    activeMembers: current.activeMembers,
    onlyCurrentTurnMessages: true,
    fetchDistributionMeta: true,
  });
}

export async function executeTargetArchive(
  ctx: BotExecutionContext,
  flowId: string,
  targetId: string,
  archived = true,
  existingFlow?: PersistedBotFlow,
): Promise<BotFlowReceipt> {
  const loaded = await ctx.adapter.loadTarget(targetId);
  if (loaded.kind === 'bot') {
    const version = loaded.bot.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new CliError('PROTOCOL_ERROR', '智能体缺少有效的 version 版本号，已拒绝盲目执行归档写入');
    }
    const updated = await ctx.management.setBotArchived(loaded.targetId, version, archived);
    if (Boolean(updated.archived) !== archived) {
      throw new CliError('OUTCOME_UNKNOWN', '归档状态更新回执不一致，请重新查询确认');
    }
  } else {
    const updated = await ctx.management.setGroupArchived(loaded.targetId, archived);
    if (Boolean(updated.archived) !== archived) {
      throw new CliError('OUTCOME_UNKNOWN', '指挥官小队归档状态更新回执不一致，请重新查询确认');
    }
  }

  if (archived) {
    const home = await executeFactoryHome(ctx, flowId, existingFlow);
    return {
      ...home,
      summary: `已归档${loaded.kind === 'group' ? '指挥官小队' : '智能体'}「${loaded.name}」`,
      verification: {
        outcome: 'ARCHIVED_CHANGED',
        evidence: { targetId: loaded.targetId, archived: true },
      },
    };
  }

  return executeTargetOpen(ctx, flowId, existingFlow, loaded.targetId, 'setup');
}
