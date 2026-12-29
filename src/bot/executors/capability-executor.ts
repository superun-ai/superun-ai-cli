/** 5 大装备管理（配置直改、内置能力插件开关、小队成员增删+自动分工同步、一步上传绑知识库、定时任务、技能包、记忆与云电脑）执行器。 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { isBotId, type BotRecord, type BotRoutineSummary } from '../../api/bot-management-api.js';
import type { BotConversationMode } from '../../transport/bot-gateway-client.js';
import { CliError } from '../../output/exit-codes.js';
import { object, text } from '../../contracts/value.js';
import type {
  ActionChoiceOption,
  BotActionRequest,
  BotConfigDiff,
  BotFlowReceipt,
  ExecutableBotAction,
} from '../contracts.js';
import type { PersistedActiveTurn, PersistedBotFlow } from '../flow-store.js';
import { scrubInternalTokens } from '../instance/skill-renderer.js';
import {
  buildGroupSetupOpeningDirective,
  commanderRoleLabel,
  extractBoundLibraryIds,
} from '../setup-protocol.js';
import { issueOneTimeChoiceRevision } from '../question-mapper.js';
import {
  computeBotConfigDiff,
  formatRoutineScheduleSummary,
  isSystemInternalRoutine,
  pluginDisplayLabel,
} from '../digest-projector.js';
import { factoryWorkspaceUrl, type BotTargetAdapter, type LoadedFactoryTarget } from '../target-adapter.js';
import {
  createProgressHandler,
  finalizeTargetReceipt,
  type BotExecutionContext,
} from '../receipt-builder.js';

function requireValidVersion(version: number | undefined, label: string): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new CliError('PROTOCOL_ERROR', `${label}缺少有效的 version 版本号，已停止盲目覆盖写入`);
  }
  return version;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return setB.size === new Set(a).size && a.every((v) => setB.has(v));
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

const ALLOWED_CONFIG_PATCH_PARAMS = new Set([
  'section',
  'targetId',
  'pluginMcps',
  'enablePlugins',
  'disablePlugins',
  'name',
  'description',
  'instructions',
  'modelId',
  'cloudComputerEnabled',
  'sharedMemoryEnabled',
  'personalMemoryEnabled',
]);

function parseStrictStringArrayParam(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new CliError('INVALID_ARGUMENT', `配置参数 ${fieldName} 必须是字符串数组`);
  }
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new CliError(
        'INVALID_ARGUMENT',
        `配置参数 ${fieldName} 中包含无效元素，所有元素必须为非空字符串`,
      );
    }
    result.push(item.trim());
  }
  return result;
}

function mapTokenFromCardItems(
  token: string,
  items: ReadonlyArray<{ id: string; sha256?: string }>,
  label: string,
): { id: string; sha256?: string } {
  const trimmed = token.trim();
  if (/^opt_\d+$/.test(trimmed)) {
    const item = items[Number(trimmed.slice(4))];
    if (!item) throw new CliError('INVALID_ARGUMENT', `无效的${label}选项：${token}`);
    return item;
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const item = items[Number(trimmed) - 1];
    if (!item) throw new CliError('INVALID_ARGUMENT', `无效的${label}编号：${token}`);
    return item;
  }
  const byId = items.find((item) => item.id === trimmed);
  if (!byId) {
    throw new CliError('INVALID_ARGUMENT', `所选${label} "${token}" 不在当前选择卡范围内`);
  }
  return byId;
}

/**
 * 面板直改并发护栏：按 setup 会话底层真实 runtimeStatus 校验空闲资格（未知或运行中一律拦截），
 * 避免待答题卡掩盖后台运行状态导致 68101004 乐观锁冲突。
 */
async function assertIdleForDirectWrite(
  ctx: BotExecutionContext,
  target: LoadedFactoryTarget,
  existingFlow: PersistedBotFlow | undefined,
) {
  const live = await ctx.adapter.readConversationSnapshot(
    target,
    'setup',
    existingFlow?.setupConversationId,
    ctx.signal,
    { includeLegacyFallback: false },
  );
  const rt = live.snapshot.runtimeStatus;
  if (
    live.snapshot.state === 'RUNNING' ||
    live.snapshot.state === 'UNKNOWN' ||
    (rt !== 'idle' && rt !== 'terminated')
  ) {
    throw new CliError(
      'BUSINESS_ERROR',
      `当前设定会话状态为 ${rt}（非空闲态），为避免与智能体写配置冲突，请等待本轮结束或先停止任务后再修改装备`,
      { runtimeStatus: rt, turnState: live.snapshot.state },
    );
  }
  return live;
}

const TRIAL_INPLACE_NOTE = '（配置已保存生效，当前仍在对话中使用，可直接继续发消息使用）';

function withInPlaceTrialSummary(
  mode: BotConversationMode,
  baseSummary: string | undefined,
  target: LoadedFactoryTarget,
  configDiff?: BotConfigDiff,
): string | undefined {
  if (mode !== 'trial') return baseSummary;
  const kindLabel = target.kind === 'group' ? '指挥官小队' : '智能体';
  const head =
    baseSummary ??
    (configDiff && (configDiff.changes.length > 0 || configDiff.warnings.length > 0)
      ? `[${kindLabel} · ${target.name} | 在对话中使用] 配置已保存（v${configDiff.previousVersion} -> v${configDiff.currentVersion}）：${configDiff.changes.join('；') || '配置版本已更新'}`
      : `[${kindLabel} · ${target.name} | 在对话中使用] 配置已原地保存`);
  return `${head}${TRIAL_INPLACE_NOTE}`;
}

/**
 * 试聊态原地修改配置时，仍以当前模式（trial/setup）的会话快照与 conversationId 生成回执，
 * 避免 setup 遗留题卡或 setupConversationId 串入试聊回执，同时顺带保留已发现的 setupConversationId。
 */
async function resolveViewSnapshotForMode(
  ctx: BotExecutionContext,
  target: LoadedFactoryTarget,
  mode: BotConversationMode,
  existingFlow: PersistedBotFlow | undefined,
  setupLive?: Awaited<ReturnType<BotTargetAdapter['readConversationSnapshot']>>,
) {
  if (mode === 'setup' && setupLive) {
    return {
      snapshot: setupLive.snapshot,
      conversationId: setupLive.conversationId,
      conversationMode: 'setup' as const,
      activeMembers: setupLive.activeMembers,
      flowForReceipt: existingFlow,
    };
  }
  const viewLive = await ctx.adapter.readConversationSnapshot(
    target,
    mode,
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
    ctx.signal,
  );
  const flowForReceipt =
    mode === 'trial' && setupLive?.conversationId && existingFlow
      ? { ...existingFlow, setupConversationId: setupLive.conversationId }
      : existingFlow;
  return {
    snapshot: viewLive.snapshot,
    conversationId: viewLive.conversationId,
    conversationMode: mode,
    activeMembers: viewLive.activeMembers,
    flowForReceipt,
  };
}

export async function executeCapabilityMenu(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
): Promise<BotFlowReceipt> {
  const target = await ctx.adapter.loadTarget(targetId);
  const live = await ctx.adapter.readConversationSnapshot(
    target,
    mode,
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
    ctx.signal,
  );

  const enabledPlugins = target.effectiveBot.config?.pluginMcps ?? [];
  const serverAvailable = Array.isArray(target.effectiveBot.availablePluginMcps)
    ? target.effectiveBot.availablePluginMcps
    : [];
  const allKnownPlugins = [...new Set([...serverAvailable, ...enabledPlugins])];
  const boundLibs = extractBoundLibraryIds(target.effectiveBot.config);
  const visibleRoutines = (target.effectiveBot.config?.routines ?? []).filter(
    (r) => !isSystemInternalRoutine(r),
  );

  const menuActions: ExecutableBotAction[] = [];

  if (allKnownPlugins.length > 0) {
    menuActions.push({
      id: 'config.patch',
      label: `开关内置能力插件（当前已启用 ${enabledPlugins.length}/${allKnownPlugins.length}）`,
      description: `一键开启/关闭：${allKnownPlugins.map(pluginDisplayLabel).join('、')}`,
      category: 'capability',
      requiresUserDecision: true,
      presetInput: { params: { section: 'plugins' } },
      inputSpec: { kind: 'none' },
    });
  }
  menuActions.push({
    id: 'kb.upload_and_bind',
    label: `上传本地文档到知识库并绑定（当前已绑 ${boundLibs.length} 个知识库）`,
    description: '输入本地文档或压缩包路径，自动完成建库或选库、OSS 分片上传、绑定与索引构建',
    category: 'capability',
    requiresUserDecision: true,
    inputSpec: { kind: 'text', prompt: '请输入要上传到知识库的本地文件绝对或相对路径' },
  });

  menuActions.push(
    {
      id: 'kb.list',
      label: `查看或解绑已绑定知识库（当前 ${boundLibs.length} 个）`,
      description: '查看知识库目录条目或解绑知识库',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'routine.list',
      label: `管理定时例行任务（当前 ${visibleRoutines.length} 个任务）`,
      description: '查看已有定时任务，支持用“每天 09:00 / 每周一、三 09:30”新增、启停、删除任务',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    ...(target.kind === 'group'
      ? [
          {
            id: 'group.members' as const,
            label: `管理小队成员（当前 ${target.members.length} 名成员）`,
            description: '勾选新增或移出小队成员，保存后自动通知指挥官更新分工',
            category: 'capability' as const,
            requiresUserDecision: true,
            inputSpec: { kind: 'none' as const },
          },
        ]
      : []),
    {
      id: 'desktop.inspect',
      label: `查看云电脑实时画面与接管链接（当前${target.effectiveBot.config?.cloudComputer?.enabled ? '已开启' : '未开启'}）`,
      description: '获取云电脑 noVNC 实时画面直达地址或一键开启云电脑',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'memory.list',
      label: '查看或清理共享偏好记忆',
      description: '读取智能体已沉淀的长期共享偏好条目，支持按条删除',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'skill.inspect',
      label: `查看已掌握的自定义技能（当前 ${(target.effectiveBot.config?.skills ?? []).length} 个）`,
      description: '查看智能体已学会的自定义技能列表与说明（新技能直接通过对话调教让它学习）',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    {
      id: 'usage.query',
      label: '查看算力消耗流水（用量）',
      description: '查询当前智能体或指挥官小队的 GLOW_TOKEN 算力账单明细',
      category: 'capability',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    },
    mode === 'trial'
      ? {
          id: 'trial.send',
          label: '继续对话',
          description: '直接提下一个任务或追问',
          category: 'primary',
          requiresUserDecision: true,
          inputSpec: { kind: 'text', prompt: '请输入要测试或处理的真实任务', allowFiles: true },
        }
      : {
          id: 'setup.send',
          label: '继续对话设置',
          description: '直接对话告诉我怎么修改智能体的职责与规则',
          category: 'primary',
          requiresUserDecision: true,
          inputSpec: { kind: 'text', prompt: '请告诉我你想怎么修改智能体的职责或规则', allowFiles: true },
        },
  );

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
    overrideState: 'COMPLETED',
    summary: `[${target.kind === 'group' ? '指挥官小队' : '智能体'} · ${target.name}] 装备与能力管理中心`,
    overrideActions: menuActions,
  });
}

export async function executeConfigPatch(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const bot = beforeTarget.effectiveBot;
  const botVersion = requireValidVersion(bot.version, '智能体');
  const currentEnabled = new Set((bot.config?.pluginMcps ?? []).filter(Boolean));
  const availableKeys = Array.isArray(bot.availablePluginMcps) ? bot.availablePluginMcps : [];
  const allPluginKeys = [...new Set([...availableKeys, ...currentEnabled])];

  const pluginOptions: ActionChoiceOption[] = allPluginKeys.map((key) => ({
    id: key,
    label: `${pluginDisplayLabel(key)} [${currentEnabled.has(key) ? '当前已开启 -> 选中将关闭' : '当前未开启 -> 选中将开启'}]`,
  }));
  const choiceKey = `plugins:${bot.botId}`;

  // 交互式内置能力插件选择面板
  if (
    params.section === 'plugins' &&
    !req.input?.selected &&
    params.pluginMcps === undefined &&
    params.enablePlugins === undefined &&
    params.disablePlugins === undefined
  ) {
    const view = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, existingFlow);
    if (allPluginKeys.length === 0) {
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow: view.flowForReceipt,
        target: beforeTarget,
        mode,
        snapshot: view.snapshot,
        conversationId: view.conversationId,
        conversationMode: view.conversationMode,
        activeMembers: view.activeMembers,
        includeSnapshotMessages: false,
        summary: '当前智能体或账号暂无可开关的内置能力插件（服务端 availablePluginMcps 为空）',
      });
    }
    const cardRevision = issueOneTimeChoiceRevision(choiceKey, pluginOptions, botVersion);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: view.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: view.snapshot,
      conversationId: view.conversationId,
      conversationMode: view.conversationMode,
      activeMembers: view.activeMembers,
      includeSnapshotMessages: false,
      pendingLocalChoice: {
        key: choiceKey,
        revision: cardRevision,
        targetId: beforeTarget.targetId,
        resourceVersion: botVersion,
        items: pluginOptions.map((o) => ({ id: o.id })),
      },
      summary: `请勾选要切换开关状态的内置能力插件（当前已开启：${[...currentEnabled].map(pluginDisplayLabel).join('、') || '无'}）`,
      overrideActions: [
        {
          id: 'config.patch',
          label: '切换选中的内置能力插件开关',
          category: 'capability',
          requiresUserDecision: true,
          presetInput: { params: { section: 'plugins_toggle' } },
          inputSpec: {
            kind: 'choice',
            prompt: '请勾选要切换开关状态的内置能力插件（可多选）：',
            revision: cardRevision,
            multiSelect: true,
            allowOther: false,
            options: pluginOptions,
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
  const live = await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);

  const unknownParamKey = Object.keys(params).find((k) => !ALLOWED_CONFIG_PATCH_PARAMS.has(k));
  if (unknownParamKey) {
    throw new CliError('INVALID_ARGUMENT', `不支持的 config.patch 参数字段：${unknownParamKey}`);
  }
  if (params.name !== undefined && (typeof params.name !== 'string' || !params.name.trim())) {
    throw new CliError('INVALID_ARGUMENT', '配置参数 name 必须是非空字符串');
  }
  if (params.description !== undefined && typeof params.description !== 'string') {
    throw new CliError('INVALID_ARGUMENT', '配置参数 description 必须是字符串');
  }
  if (params.instructions !== undefined && typeof params.instructions !== 'string') {
    throw new CliError('INVALID_ARGUMENT', '配置参数 instructions 必须是字符串');
  }
  if (params.modelId !== undefined && (typeof params.modelId !== 'string' || !params.modelId.trim())) {
    throw new CliError('INVALID_ARGUMENT', '配置参数 modelId 必须是非空字符串');
  }
  if (params.cloudComputerEnabled !== undefined && typeof params.cloudComputerEnabled !== 'boolean') {
    throw new CliError('INVALID_ARGUMENT', '配置参数 cloudComputerEnabled 必须是布尔值（true/false）');
  }
  if (params.sharedMemoryEnabled !== undefined && typeof params.sharedMemoryEnabled !== 'boolean') {
    throw new CliError('INVALID_ARGUMENT', '配置参数 sharedMemoryEnabled 必须是布尔值（true/false）');
  }
  if (params.personalMemoryEnabled !== undefined && typeof params.personalMemoryEnabled !== 'boolean') {
    throw new CliError('INVALID_ARGUMENT', '配置参数 personalMemoryEnabled 必须是布尔值（true/false）');
  }

  let nextPlugins: string[] | undefined;
  let explicitFullPluginOverwrite = false;
  let pluginAddedKeys: string[] = [];
  let pluginRemovedKeys: string[] = [];
  if (params.section === 'plugins_toggle' || req.input?.selected || req.input?.revision) {
    const consumed = await ctx.flowStore.consumeLocalChoice({
      flowId,
      expectedKeyPrefix: choiceKey,
      expectedTargetId: beforeTarget.targetId,
      providedRevision: req.input?.revision,
    });
    workingFlow = consumed.updatedFlow;
    const cardItems = consumed.card.items ?? [];
    if (
      consumed.card.resourceVersion !== botVersion ||
      !sameStringList(
        cardItems.map((i) => i.id),
        allPluginKeys,
      )
    ) {
      throw new CliError(
        'STALE_INTERACTION',
        '智能体插件配置已在其他端发生变更，已拒绝使用旧选择覆盖最新配置，请刷新面板后重试',
        { expectedVersion: consumed.card.resourceVersion, currentVersion: botVersion },
      );
    }
    const toggled = new Set(currentEnabled);
    for (const tok of req.input?.selected ?? []) {
      const resolvedKey = mapTokenFromCardItems(tok, cardItems, '内置能力插件').id;
      if (toggled.has(resolvedKey)) {
        toggled.delete(resolvedKey);
        pluginRemovedKeys.push(resolvedKey);
      } else {
        toggled.add(resolvedKey);
        pluginAddedKeys.push(resolvedKey);
      }
    }
    nextPlugins = [...toggled];
  } else if (params.pluginMcps !== undefined) {
    explicitFullPluginOverwrite = true;
    nextPlugins = [...new Set(parseStrictStringArrayParam(params.pluginMcps, 'pluginMcps'))];
  } else if (params.enablePlugins !== undefined || params.disablePlugins !== undefined) {
    const set = new Set(currentEnabled);
    const toEnable =
      params.enablePlugins !== undefined
        ? parseStrictStringArrayParam(params.enablePlugins, 'enablePlugins')
        : [];
    const toDisable =
      params.disablePlugins !== undefined
        ? parseStrictStringArrayParam(params.disablePlugins, 'disablePlugins')
        : [];
    for (const k of toEnable) {
      set.add(k);
      pluginAddedKeys.push(k);
    }
    for (const k of toDisable) {
      set.delete(k);
      pluginRemovedKeys.push(k);
    }
    pluginAddedKeys = [...new Set(pluginAddedKeys)];
    pluginRemovedKeys = [...new Set(pluginRemovedKeys)];
    nextPlugins = [...set];
  }

  const nextName = typeof params.name === 'string' ? params.name.trim() : undefined;
  const nextDesc = typeof params.description === 'string' ? params.description.trim() : undefined;
  const nextInst = typeof params.instructions === 'string' ? params.instructions.trim() : undefined;
  const nextModel = typeof params.modelId === 'string' ? params.modelId.trim() : undefined;
  const nextCloud =
    typeof params.cloudComputerEnabled === 'boolean' ? params.cloudComputerEnabled : undefined;
  const nextSharedMem =
    typeof params.sharedMemoryEnabled === 'boolean' ? params.sharedMemoryEnabled : undefined;
  const nextPersonalMem =
    typeof params.personalMemoryEnabled === 'boolean' ? params.personalMemoryEnabled : undefined;

  const groupProfileChanged =
    beforeTarget.kind === 'group' &&
    (nextName !== undefined || nextDesc !== undefined || nextInst !== undefined);

  const buildBotPatch = (baseBot: BotRecord): Record<string, unknown> => {
    const payload: Record<string, unknown> = {};
    if (beforeTarget.kind === 'bot') {
      if (nextName !== undefined) payload.name = nextName;
      if (nextDesc !== undefined) payload.description = nextDesc;
      if (nextInst !== undefined) payload.instructions = nextInst;
    }
    if (nextModel !== undefined) payload.modelId = nextModel;
    if (nextPlugins !== undefined) payload.pluginMcps = nextPlugins;
    if (nextCloud !== undefined) {
      payload.cloudComputer = { ...(baseBot.config?.cloudComputer ?? {}), enabled: nextCloud };
    }
    if (nextSharedMem !== undefined || nextPersonalMem !== undefined) {
      payload.memory = {
        ...(baseBot.config?.memory ?? {}),
        ...(nextSharedMem !== undefined ? { enabled: nextSharedMem } : {}),
        ...(nextPersonalMem !== undefined ? { personalEnabled: nextPersonalMem } : {}),
      };
    }
    return payload;
  };

  let patchPayload = buildBotPatch(bot);
  if (!groupProfileChanged && Object.keys(patchPayload).length === 0) {
    throw new CliError(
      'INVALID_ARGUMENT',
      'config.patch 未提供任何有效的配置修改字段（支持 name / description / instructions / modelId / pluginMcps / enablePlugins / disablePlugins / cloudComputerEnabled / sharedMemoryEnabled / personalMemoryEnabled）',
    );
  }

  if (groupProfileChanged && beforeTarget.kind === 'group') {
    const groupVersion = requireValidVersion(beforeTarget.group.version, '指挥官小队');
    await ctx.management.saveGroup({
      groupId: beforeTarget.targetId,
      expectedVersion: groupVersion,
      ...(nextName !== undefined ? { name: nextName } : {}),
      ...(nextDesc !== undefined ? { description: nextDesc } : {}),
      ...(nextInst !== undefined ? { instructions: nextInst } : {}),
    });
  }
  if (Object.keys(patchPayload).length > 0) {
    let targetBotVersion = botVersion;
    if (groupProfileChanged) {
      // saveGroup 成功后服务端已同步递增指挥官版本：重读最新指挥官，核对本次要改的模型与装备字段未被其他端并发篡改，再用新版本提交第二段
      let secondStepWriteDispatched = false;
      try {
        const leaderAfterGroup = await ctx.management.getBot(bot.botId);
        targetBotVersion = requireValidVersion(leaderAfterGroup.version, '指挥官智能体');
        const modelDrifted =
          nextModel !== undefined && (leaderAfterGroup.config?.modelId ?? '') !== (bot.config?.modelId ?? '');
        const pluginsDrifted =
          nextPlugins !== undefined &&
          !sameStringSet(leaderAfterGroup.config?.pluginMcps ?? [], bot.config?.pluginMcps ?? []);
        const cloudDrifted =
          nextCloud !== undefined &&
          Boolean(leaderAfterGroup.config?.cloudComputer?.enabled) !==
            Boolean(bot.config?.cloudComputer?.enabled);
        const memDrifted =
          (nextSharedMem !== undefined || nextPersonalMem !== undefined) &&
          (leaderAfterGroup.config?.memory?.enabled !== bot.config?.memory?.enabled ||
            leaderAfterGroup.config?.memory?.personalEnabled !== bot.config?.memory?.personalEnabled);
        if (modelDrifted || pluginsDrifted || cloudDrifted || memDrifted) {
          throw new CliError(
            'STALE_INTERACTION',
            '保存小队资料期间检测到指挥官模型或装备配置被并发修改，已停止第二段写入以避免覆盖他人变更',
          );
        }
        patchPayload = buildBotPatch(leaderAfterGroup);
        secondStepWriteDispatched = true;
        await ctx.management.patchBot(bot.botId, targetBotVersion, patchPayload);
      } catch (secondStepErr) {
        const reason = secondStepErr instanceof Error ? secondStepErr.message : '指挥官装备配置更新失败';
        let readbackSucceeded = false;
        const partialTarget = await ctx.adapter
          .loadTarget(targetId)
          .then((loaded) => {
            readbackSucceeded = true;
            return loaded;
          })
          .catch(() => beforeTarget);

        const isDeterministicPreCommit =
          !secondStepWriteDispatched ||
          (secondStepErr instanceof CliError &&
            (secondStepErr.code === 'INVALID_ARGUMENT' ||
              secondStepErr.code === 'AUTH_REQUIRED' ||
              secondStepErr.code === 'STALE_INTERACTION' ||
              (secondStepErr.code === 'BUSINESS_ERROR' &&
                typeof secondStepErr.details.httpStatus === 'number' &&
                secondStepErr.details.httpStatus >= 400 &&
                secondStepErr.details.httpStatus < 500)));

        if (secondStepWriteDispatched && readbackSucceeded && !isDeterministicPreCommit) {
          const observedBot = partialTarget.effectiveBot;
          const allApplied =
            (nextModel === undefined || observedBot.config?.modelId === nextModel) &&
            (nextPlugins === undefined || sameStringSet(observedBot.config?.pluginMcps ?? [], nextPlugins)) &&
            (nextCloud === undefined || Boolean(observedBot.config?.cloudComputer?.enabled) === nextCloud) &&
            (nextSharedMem === undefined || observedBot.config?.memory?.enabled === nextSharedMem) &&
            (nextPersonalMem === undefined ||
              observedBot.config?.memory?.personalEnabled === nextPersonalMem);
          if (allApplied) {
            const fullDiff = computeBotConfigDiff(beforeTarget, partialTarget);
            const appliedView = await resolveViewSnapshotForMode(ctx, partialTarget, mode, workingFlow, live);
            return finalizeTargetReceipt(ctx, {
              flowId,
              existingFlow: appliedView.flowForReceipt,
              target: partialTarget,
              mode,
              snapshot: appliedView.snapshot,
              conversationId: appliedView.conversationId,
              conversationMode: appliedView.conversationMode,
              activeMembers: appliedView.activeMembers,
              includeSnapshotMessages: false,
              ...(mode === 'trial'
                ? { summary: withInPlaceTrialSummary(mode, undefined, partialTarget, fullDiff) }
                : {}),
              verification: {
                outcome: 'CONFIG_SAVED',
                ...(fullDiff ? { configDiff: fullDiff } : {}),
              },
            });
          }
        }

        const partialDiff = computeBotConfigDiff(beforeTarget, partialTarget);
        const outcomeDeterministic = isDeterministicPreCommit;
        const isConflictOrFullOverwrite =
          explicitFullPluginOverwrite ||
          (secondStepErr instanceof CliError && secondStepErr.code === 'STALE_INTERACTION');
        const retryParams: Record<string, unknown> = {
          ...(nextModel !== undefined ? { modelId: nextModel } : {}),
          ...(explicitFullPluginOverwrite && nextPlugins !== undefined
            ? { pluginMcps: nextPlugins }
            : {
                ...(pluginAddedKeys.length > 0 ? { enablePlugins: pluginAddedKeys } : {}),
                ...(pluginRemovedKeys.length > 0 ? { disablePlugins: pluginRemovedKeys } : {}),
              }),
          ...(nextCloud !== undefined ? { cloudComputerEnabled: nextCloud } : {}),
          ...(nextSharedMem !== undefined ? { sharedMemoryEnabled: nextSharedMem } : {}),
          ...(nextPersonalMem !== undefined ? { personalMemoryEnabled: nextPersonalMem } : {}),
        };
        const recoveryActions: ExecutableBotAction[] = outcomeDeterministic
          ? [
              {
                id: 'config.patch',
                label: isConflictOrFullOverwrite
                  ? '核对最新配置后确认补做指挥官装备修改'
                  : '仅补做未完成的指挥官装备增量修改',
                category: 'recovery',
                requiresUserDecision: isConflictOrFullOverwrite,
                presetInput: { params: retryParams },
                inputSpec: { kind: 'none' },
              },
              {
                id: 'target.open',
                label: '刷新主工作台核对最新配置',
                category: 'primary',
                requiresUserDecision: true,
                inputSpec: { kind: 'none' },
              },
            ]
          : [
              {
                id: 'target.open',
                label: '刷新主工作台核对第二段写入是否已落库',
                category: 'recovery',
                requiresUserDecision: false,
                inputSpec: { kind: 'none' },
              },
            ];
        const partialView = await resolveViewSnapshotForMode(ctx, partialTarget, mode, workingFlow, live);
        const partialReceipt = await finalizeTargetReceipt(ctx, {
          flowId,
          existingFlow: partialView.flowForReceipt,
          target: partialTarget,
          mode,
          snapshot: partialView.snapshot,
          conversationId: partialView.conversationId,
          conversationMode: partialView.conversationMode,
          activeMembers: partialView.activeMembers,
          includeSnapshotMessages: false,
          overrideState: 'UNKNOWN',
          summary: outcomeDeterministic
            ? `小队基础资料已保存，但指挥官装备配置（${Object.keys(patchPayload).join(', ')}）尚未保存：${reason}`
            : `小队基础资料已保存，指挥官装备配置（${Object.keys(patchPayload).join(', ')}）请求结果未知：${reason}（请先刷新核对，勿盲目重复写入）`,
          verification: {
            outcome: 'CONFIG_SAVED',
            ...(partialDiff ? { configDiff: partialDiff } : {}),
            evidence: {
              groupProfileSaved: true,
              botCapabilitiesSaved: outcomeDeterministic ? false : 'unknown',
              remainingBotFields: Object.keys(patchPayload),
            },
          },
          overrideActions: recoveryActions,
        });
        return {
          ...partialReceipt,
          state: 'UNKNOWN',
          error: {
            code: !outcomeDeterministic
              ? 'OUTCOME_UNKNOWN'
              : secondStepErr instanceof CliError
                ? secondStepErr.code
                : 'PARTIAL_CONFIG_UPDATE',
            message: reason,
            writeOutcomeDeterministic: outcomeDeterministic,
            retryable: outcomeDeterministic,
          },
        };
      }
    } else {
      await ctx.management.patchBot(bot.botId, targetBotVersion, patchPayload);
    }
  }

  const afterTarget = await ctx.adapter.loadTarget(targetId);
  const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
  const afterView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, workingFlow, live);

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: afterView.flowForReceipt,
    target: afterTarget,
    mode,
    snapshot: afterView.snapshot,
    conversationId: afterView.conversationId,
    conversationMode: afterView.conversationMode,
    activeMembers: afterView.activeMembers,
    includeSnapshotMessages: false,
    ...(mode === 'trial'
      ? { summary: withInPlaceTrialSummary(mode, undefined, afterTarget, configDiff) }
      : {}),
    verification: {
      outcome: 'CONFIG_SAVED',
      ...(configDiff ? { configDiff } : {}),
    },
  });
}

export async function executeGroupMembers(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  if (beforeTarget.kind !== 'group') {
    throw new CliError('INVALID_ARGUMENT', '只有指挥官小队（grp_...）支持管理小队成员');
  }
  const groupVersion = requireValidVersion(beforeTarget.group.version, '指挥官小队');

  const params = object(req.input?.params);
  const allBots = await ctx.management.listAllBots({ includeArchived: false });
  const currentIds = beforeTarget.group.memberBotIds ?? [];
  const currentSet = new Set(currentIds);

  const botById = new Map<string, BotRecord>(allBots.map((b) => [b.botId, b]));
  for (const existingMember of beforeTarget.members) {
    if (!botById.has(existingMember.botId)) {
      botById.set(existingMember.botId, {
        botId: existingMember.botId,
        name: existingMember.name,
        description: existingMember.description,
      });
    }
  }

  const live = await ctx.adapter.readConversationSnapshot(
    beforeTarget,
    'setup',
    existingFlow?.setupConversationId,
    ctx.signal,
  );
  const runningBotIds = new Set(
    (live.activeMembers ?? [])
      .filter((m) => m.status === 'running' || m.status === 'rescheduling')
      .map((m) => m.botId),
  );

  const pendingReview =
    existingFlow?.pendingRosterReview?.groupId === targetId ? existingFlow.pendingRosterReview : undefined;

  const hasExplicitSet = Array.isArray(params.memberBotIds) || typeof params.memberBotIds === 'string';
  const hasAddRemove = params.addBotIds !== undefined || params.removeBotIds !== undefined;
  const hasSelected = Array.isArray(req.input?.selected) && req.input!.selected!.length > 0;

  if (params.resumeRosterReview === true && pendingReview) {
    return runOrResumeRosterReview(ctx, {
      flowId,
      existingFlow,
      beforeTarget,
      updatedTarget: beforeTarget,
      addedIds: pendingReview.addedIds,
      removedIds: pendingReview.removedIds,
      addedNames: pendingReview.addedNames,
      removedNames: pendingReview.removedNames,
      botById,
      existingReview: pendingReview,
      returnMode: pendingReview.returnMode ?? mode,
      timeoutSeconds: req.waitTimeoutSeconds,
    });
  }

  const candidateBots = [...botById.values()].filter((b) => b.botId !== beforeTarget.leaderBotId);
  const options: ActionChoiceOption[] = candidateBots.map((b) => {
    const inTeam = currentSet.has(b.botId);
    const isRunning = runningBotIds.has(b.botId);
    const safeName = scrubInternalTokens(b.name || b.config?.name || '') || '未命名智能体';
    const safeDesc = scrubInternalTokens(b.config?.description || b.description || '') || '单智能体';
    return {
      id: b.botId,
      label: `${safeName} ${inTeam ? '[当前在队]' : '[未入队]'}${isRunning ? ' (运行中不可移出)' : ''}`,
      description: safeDesc,
    };
  });
  const choiceKey = `group.members:${targetId}`;

  if (!hasExplicitSet && !hasAddRemove && !hasSelected) {
    const cardRevision = issueOneTimeChoiceRevision(choiceKey, options, groupVersion);
    const actions: ExecutableBotAction[] = [];
    if (pendingReview && sameStringSet(currentIds, pendingReview.memberBotIds)) {
      actions.push({
        id: 'group.members',
        label: '继续完成上次成员变更后的指挥官分工同步',
        description: '上次成员名单已落库，但通知指挥官复盘分工中断，点击补发/续等分工确认',
        category: 'recovery',
        requiresUserDecision: false,
        presetInput: { params: { resumeRosterReview: true } },
        inputSpec: { kind: 'none' },
      });
    }
    actions.push(
      {
        id: 'group.members',
        label: '保存选定的小队成员名单并自动通知指挥官更新分工',
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: {
          kind: 'choice',
          prompt: '请勾选调整后小队应包含的全部成员智能体（至少 1 个）：',
          revision: cardRevision,
          multiSelect: true,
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
    );
    const panelView = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, existingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: panelView.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: panelView.snapshot,
      conversationId: panelView.conversationId,
      conversationMode: panelView.conversationMode,
      activeMembers: panelView.activeMembers,
      includeSnapshotMessages: false,
      pendingLocalChoice: {
        key: choiceKey,
        revision: cardRevision,
        targetId,
        resourceVersion: groupVersion,
        items: options.map((o) => ({ id: o.id })),
      },
      summary: `管理指挥官小队「${beforeTarget.name}」成员（当前在队 ${currentIds.length} 人）：请勾选调整后的完整成员名单`,
      overrideActions: actions,
    });
  }

  let workingFlow = existingFlow;
  await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);

  const candidateIds = candidateBots.map((b) => b.botId);
  const toIdList = (val: unknown): string[] => {
    if (Array.isArray(val)) return val.filter((v): v is string => typeof v === 'string').map((s) => s.trim());
    if (typeof val === 'string')
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return [];
  };

  let nextMemberIds: string[];
  if (hasSelected || req.input?.revision) {
    const consumed = await ctx.flowStore.consumeLocalChoice({
      flowId,
      expectedKeyPrefix: choiceKey,
      expectedTargetId: targetId,
      providedRevision: req.input?.revision,
    });
    workingFlow = consumed.updatedFlow;
    const cardItems = consumed.card.items ?? [];
    if (
      consumed.card.resourceVersion !== groupVersion ||
      !sameStringList(
        cardItems.map((i) => i.id),
        candidateIds,
      )
    ) {
      throw new CliError(
        'STALE_INTERACTION',
        '小队成员名单或候选智能体已发生变化，已拦截旧卡片覆盖，请重新打开成员面板确认后再提交',
        { expectedVersion: consumed.card.resourceVersion, currentVersion: groupVersion },
      );
    }
    nextMemberIds = (req.input?.selected ?? []).map(
      (tok) => mapTokenFromCardItems(tok, cardItems, '小队成员').id,
    );
  } else if (hasExplicitSet) {
    nextMemberIds = toIdList(params.memberBotIds);
  } else {
    const working = new Set(currentIds);
    for (const id of toIdList(params.addBotIds)) working.add(id);
    for (const id of toIdList(params.removeBotIds)) working.delete(id);
    nextMemberIds = [...working];
  }
  nextMemberIds = [...new Set(nextMemberIds)].filter((id) => id !== beforeTarget.leaderBotId);

  if (nextMemberIds.length === 0) {
    throw new CliError('INVALID_ARGUMENT', '指挥官小队至少需要保留 1 个成员智能体');
  }
  if (nextMemberIds.some((id) => !isBotId(id))) {
    throw new CliError('INVALID_ARGUMENT', '成员列表中包含无效的 bot_ 标识');
  }

  const removedIds = currentIds.filter((id) => !nextMemberIds.includes(id));
  const addedIds = nextMemberIds.filter((id) => !currentSet.has(id));
  for (const rid of removedIds) {
    if (runningBotIds.has(rid)) {
      throw new CliError(
        'BUSINESS_ERROR',
        `成员 ${beforeTarget.memberNames.get(rid) ?? rid} 当前仍在运行任务，请待其空闲后再移出小队`,
      );
    }
  }

  if (addedIds.length === 0 && removedIds.length === 0) {
    // 若上次成员写入已落库（无论在 VERIFY_ROSTER 还是 PENDING_NOTIFY 阶段中断），重试同一操作时直接续做分工通知！
    if (
      pendingReview &&
      sameStringSet(currentIds, pendingReview.memberBotIds) &&
      params.skipRosterReview !== true
    ) {
      return runOrResumeRosterReview(ctx, {
        flowId,
        existingFlow: workingFlow,
        beforeTarget,
        updatedTarget: beforeTarget,
        addedIds: pendingReview.addedIds,
        removedIds: pendingReview.removedIds,
        addedNames: pendingReview.addedNames,
        removedNames: pendingReview.removedNames,
        botById,
        existingReview: { ...pendingReview, stage: 'PENDING_NOTIFY' },
        returnMode: pendingReview.returnMode ?? mode,
        timeoutSeconds: req.waitTimeoutSeconds,
      });
    }
    const unchangedView = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, workingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: unchangedView.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: unchangedView.snapshot,
      conversationId: unchangedView.conversationId,
      conversationMode: unchangedView.conversationMode,
      activeMembers: unchangedView.activeMembers,
      includeSnapshotMessages: false,
      summary: `小队「${beforeTarget.name}」成员名单未发生变化`,
    });
  }

  const resolveName = (id: string) =>
    beforeTarget.memberNames.get(id) ?? botById.get(id)?.name ?? botById.get(id)?.config?.name ?? id;
  const addedNames = addedIds.map(resolveName);
  const removedNames = removedIds.map(resolveName);

  // 写名单前先持久化预期成员与待核对阶段：即使 saveGroup 后紧接着 loadTarget 失败，重试也不会漏发分工复盘通知
  if (params.skipRosterReview !== true) {
    workingFlow = await ctx.flowStore.saveFlow(
      {
        flowId,
        workspaceId: beforeTarget.workspaceId ?? null,
        targetKind: 'group',
        targetId: beforeTarget.targetId,
        mode,
        ...(workingFlow?.setupConversationId ? { setupConversationId: workingFlow.setupConversationId } : {}),
        ...(workingFlow?.trialConversationId ? { trialConversationId: workingFlow.trialConversationId } : {}),
        pendingRosterReview: {
          groupId: beforeTarget.targetId,
          stage: 'VERIFY_ROSTER',
          returnMode: mode,
          memberBotIds: nextMemberIds,
          addedIds,
          removedIds,
          addedNames,
          removedNames,
        },
        instanceSyncIntent: {
          policy: 'ENSURE_READY',
          targetId: beforeTarget.targetId,
          originAction: 'group.members',
        },
      },
      workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
    );
  }

  try {
    await ctx.management.saveGroup({
      groupId: beforeTarget.targetId,
      expectedVersion: groupVersion,
      memberBotIds: nextMemberIds,
    });
  } catch (saveErr) {
    if (
      saveErr instanceof CliError &&
      (saveErr.code === 'INVALID_ARGUMENT' ||
        saveErr.code === 'AUTH_REQUIRED' ||
        (saveErr.code === 'BUSINESS_ERROR' &&
          typeof saveErr.details.httpStatus === 'number' &&
          saveErr.details.httpStatus >= 400 &&
          saveErr.details.httpStatus < 500))
    ) {
      // 确定性未写入成功：清理预写入的 VERIFY_ROSTER 待办
      await ctx.flowStore
        .saveFlow(
          {
            flowId,
            workspaceId: beforeTarget.workspaceId ?? null,
            targetKind: 'group',
            targetId: beforeTarget.targetId,
            mode,
            ...(workingFlow?.setupConversationId
              ? { setupConversationId: workingFlow.setupConversationId }
              : {}),
            ...(workingFlow?.trialConversationId
              ? { trialConversationId: workingFlow.trialConversationId }
              : {}),
          },
          workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
        )
        .catch(() => undefined);
    }
    throw saveErr;
  }

  let updatedTarget: Extract<LoadedFactoryTarget, { kind: 'group' }>;
  try {
    const reloaded = await ctx.adapter.loadTarget(targetId);
    if (reloaded.kind !== 'group') throw new CliError('PROTOCOL_ERROR', '小队类型异常');
    updatedTarget = reloaded;
  } catch (readbackErr) {
    const reason = readbackErr instanceof Error ? readbackErr.message : '成员回读超时';
    const fallbackView = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, workingFlow, live);
    const fallbackReceipt = await finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: fallbackView.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: fallbackView.snapshot,
      conversationId: fallbackView.conversationId,
      conversationMode: fallbackView.conversationMode,
      activeMembers: fallbackView.activeMembers,
      includeSnapshotMessages: false,
      overrideState: 'UNKNOWN',
      summary: `小队「${beforeTarget.name}」成员更新请求已提交，但回读详情或分工同步中断：${reason}`,
      verification: {
        outcome: 'MEMBERS_UPDATED',
        evidence: {
          requestedMemberBotIds: nextMemberIds,
          rosterReadbackVerified: false,
          rosterReviewCompleted: false,
        },
      },
      overrideActions: [
        {
          id: 'group.members',
          label: '核对成员并继续完成指挥官分工同步',
          category: 'recovery',
          requiresUserDecision: false,
          presetInput: { params: { resumeRosterReview: true } },
          inputSpec: { kind: 'none' },
        },
      ],
    });
    return {
      ...fallbackReceipt,
      state: 'UNKNOWN',
      error: {
        code: readbackErr instanceof CliError ? readbackErr.code : 'ROSTER_READBACK_INCOMPLETE',
        message: reason,
        writeOutcomeDeterministic: true,
        retryable: true,
      },
    };
  }

  const actualMemberIds = updatedTarget.group.memberBotIds ?? [];
  if (!sameStringSet(actualMemberIds, nextMemberIds)) {
    throw new CliError('OUTCOME_UNKNOWN', '小队成员保存后回读名单与请求不一致，请刷新查看实际成员列表', {
      requested: nextMemberIds,
      actual: actualMemberIds,
      retryable: false,
    });
  }

  if (params.skipRosterReview === true) {
    const configDiff = computeBotConfigDiff(beforeTarget, updatedTarget);
    const skipView = await resolveViewSnapshotForMode(ctx, updatedTarget, mode, workingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: skipView.flowForReceipt,
      target: updatedTarget,
      mode,
      snapshot: skipView.snapshot,
      conversationId: skipView.conversationId,
      conversationMode: skipView.conversationMode,
      activeMembers: skipView.activeMembers,
      includeSnapshotMessages: false,
      pendingRosterReview: null,
      ...(mode === 'trial'
        ? { summary: withInPlaceTrialSummary(mode, undefined, updatedTarget, configDiff) }
        : {}),
      verification: {
        outcome: 'MEMBERS_UPDATED',
        ...(configDiff ? { configDiff } : {}),
        evidence: { addedIds, removedIds, memberBotIds: actualMemberIds, rosterReviewSkipped: true },
      },
    });
  }

  return runOrResumeRosterReview(ctx, {
    flowId,
    existingFlow: workingFlow,
    beforeTarget,
    updatedTarget,
    addedIds,
    removedIds,
    addedNames: addedIds.map((id) => updatedTarget.memberNames.get(id) ?? resolveName(id)),
    removedNames,
    botById,
    returnMode: mode,
    timeoutSeconds: req.waitTimeoutSeconds,
  });
}

async function runOrResumeRosterReview(
  ctx: BotExecutionContext,
  options: {
    flowId: string;
    existingFlow: PersistedBotFlow | undefined;
    beforeTarget: Extract<LoadedFactoryTarget, { kind: 'group' }>;
    updatedTarget: Extract<LoadedFactoryTarget, { kind: 'group' }>;
    addedIds?: string[];
    removedIds?: string[];
    addedNames: string[];
    removedNames: string[];
    botById?: Map<string, BotRecord>;
    existingReview?: NonNullable<PersistedBotFlow['pendingRosterReview']>;
    returnMode: BotConversationMode;
    timeoutSeconds?: number;
  },
): Promise<BotFlowReceipt> {
  const { flowId, beforeTarget, updatedTarget, addedNames, removedNames, returnMode, timeoutSeconds } =
    options;
  const actualMemberIds = updatedTarget.group.memberBotIds ?? [];
  if (options.existingReview && !sameStringSet(actualMemberIds, options.existingReview.memberBotIds)) {
    throw new CliError(
      'OUTCOME_UNKNOWN',
      '当前服务端实际成员名单与待同步的成员变更预期不一致（前次成员保存尚未落库或已被其他端修改），已拦截向指挥官发送未生效的分工变更通知；请先核对实际成员名单',
      {
        groupId: updatedTarget.targetId,
        expectedMemberBotIds: options.existingReview.memberBotIds,
        actualMemberBotIds: actualMemberIds,
        retryable: false,
      },
    );
  }

  let reviewState: NonNullable<PersistedBotFlow['pendingRosterReview']> = options.existingReview
    ? {
        ...options.existingReview,
        stage: 'PENDING_NOTIFY',
        returnMode: options.existingReview.returnMode ?? returnMode,
      }
    : {
        groupId: updatedTarget.targetId,
        stage: 'PENDING_NOTIFY',
        returnMode,
        memberBotIds: actualMemberIds,
        ...(options.addedIds ? { addedIds: options.addedIds } : {}),
        ...(options.removedIds ? { removedIds: options.removedIds } : {}),
        addedNames,
        removedNames,
      };

  let savedFlow = await ctx.flowStore.saveFlow(
    {
      flowId,
      workspaceId: updatedTarget.workspaceId ?? null,
      targetKind: 'group',
      targetId: updatedTarget.targetId,
      mode: 'setup',
      ...(options.existingFlow?.setupConversationId
        ? { setupConversationId: options.existingFlow.setupConversationId }
        : {}),
      ...(options.existingFlow?.trialConversationId
        ? { trialConversationId: options.existingFlow.trialConversationId }
        : {}),
      pendingRosterReview: reviewState,
      instanceSyncIntent: {
        policy: 'ENSURE_READY',
        targetId: updatedTarget.targetId,
        originAction: 'group.members',
      },
    },
    options.existingFlow ? { expectedFlowRevision: options.existingFlow.flowRevision } : {},
  );

  try {
    let reviewTurn;
    if (reviewState.sentMessageId) {
      reviewTurn = await ctx.adapter.waitTurn(updatedTarget, {
        mode: 'setup',
        conversationId: reviewState.conversationId ?? savedFlow.setupConversationId,
        turnAnchor: {
          sentMessageId: reviewState.sentMessageId,
          ...(reviewState.preSendLastEventId ? { preSendLastEventId: reviewState.preSendLastEventId } : {}),
        },
        timeoutSeconds,
        onProgress: createProgressHandler(ctx, updatedTarget.targetId, 'setup'),
        signal: ctx.signal,
      });
    } else {
      const mapEntry = (nameOrId: string, id?: string) => {
        const rec = id ? options.botById?.get(id) : undefined;
        return {
          id: id ?? nameOrId,
          name: nameOrId,
          description: rec?.config?.description ?? rec?.description,
        };
      };
      const rosterDirective = buildGroupSetupOpeningDirective({
        groupName: updatedTarget.name,
        roleLabel: commanderRoleLabel(ctx.locale),
        language: ctx.locale,
        members: updatedTarget.members.map((m) => ({
          id: m.botId,
          name: m.name,
          description: m.description,
        })),
        rosterChange: {
          added: addedNames.map((n, idx) => mapEntry(n, options.addedIds?.[idx])),
          removed: removedNames.map((n, idx) => mapEntry(n, options.removedIds?.[idx])),
          description: updatedTarget.group.description ?? '',
          instructions: updatedTarget.group.instructions ?? '',
        },
      });

      let acceptedTurn: PersistedActiveTurn | undefined;
      reviewTurn = await ctx.adapter.sendPayloadAndWait(updatedTarget, {
        mode: 'setup',
        payload: { text: rosterDirective },
        timeoutSeconds,
        onMessageAccepted: async (anchor) => {
          reviewState = {
            ...reviewState,
            ...(anchor.conversationId ? { conversationId: anchor.conversationId } : {}),
            ...(anchor.sentMessageId ? { sentMessageId: anchor.sentMessageId } : {}),
            ...(anchor.preSendLastEventId ? { preSendLastEventId: anchor.preSendLastEventId } : {}),
          };
          acceptedTurn = {
            mode: 'setup',
            ...(anchor.conversationId ? { conversationId: anchor.conversationId } : {}),
            ...(anchor.sentMessageId ? { sentMessageId: anchor.sentMessageId } : {}),
            ...(anchor.preSendLastEventId ? { preSendLastEventId: anchor.preSendLastEventId } : {}),
          };
          savedFlow = await ctx.flowStore.saveFlow(
            {
              flowId,
              workspaceId: updatedTarget.workspaceId ?? null,
              targetKind: 'group',
              targetId: updatedTarget.targetId,
              mode: 'setup',
              ...(anchor.conversationId ? { setupConversationId: anchor.conversationId } : {}),
              ...(options.existingFlow?.trialConversationId
                ? { trialConversationId: options.existingFlow.trialConversationId }
                : {}),
              activeTurn: acceptedTurn,
              pendingRosterReview: reviewState,
              instanceSyncIntent: {
                policy: 'ENSURE_READY',
                targetId: updatedTarget.targetId,
                originAction: 'group.members',
              },
            },
            { expectedFlowRevision: savedFlow.flowRevision },
          );
        },
        onProgress: createProgressHandler(ctx, updatedTarget.targetId, 'setup'),
        signal: ctx.signal,
      });
    }

    let configReadbackVerified = true;
    const settledTarget = await ctx.adapter.loadTarget(updatedTarget.targetId).catch(() => {
      configReadbackVerified = false;
      return updatedTarget;
    });
    const configDiff = computeBotConfigDiff(beforeTarget, settledTarget);
    const readbackWarning = configReadbackVerified
      ? ''
      : '（注意：最新配置回读超时，设定变更尚未核实，请执行 target.open 核对设定版本）';

    // 只有指挥官真实产出回复或发出分工确认题卡/授权卡时才可标记复盘完成；FAILED / RUNNING / UNKNOWN 均保留待办（若 FAILED 清掉旧 sentMessageId 允许重发）
    const reviewCompleted =
      (reviewTurn.snapshot.state === 'COMPLETED' && reviewTurn.snapshot.turnAssistantReplies.length > 0) ||
      reviewTurn.snapshot.state === 'WAITING_INPUT' ||
      reviewTurn.snapshot.state === 'WAITING_AUTH';

    if (!reviewCompleted && reviewTurn.snapshot.state === 'FAILED') {
      reviewState = {
        ...reviewState,
        sentMessageId: undefined,
        preSendLastEventId: undefined,
      };
    }

    if (returnMode === 'trial' && reviewTurn.snapshot.state === 'COMPLETED') {
      const reviewProjected = ctx.adapter.projectReceiptMessages(
        settledTarget,
        'setup',
        reviewTurn.snapshot,
        true,
      );
      const flowWithSetupCid: PersistedBotFlow = {
        ...savedFlow,
        ...(reviewTurn.conversationId ? { setupConversationId: reviewTurn.conversationId } : {}),
      };
      const trialView = await resolveViewSnapshotForMode(ctx, settledTarget, 'trial', flowWithSetupCid);
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow: trialView.flowForReceipt,
        target: settledTarget,
        mode: 'trial',
        snapshot: trialView.snapshot,
        conversationId: trialView.conversationId,
        conversationMode: 'trial',
        activeTurn: null,
        pendingRosterReview: reviewCompleted ? null : reviewState,
        activeMembers: trialView.activeMembers,
        includeSnapshotMessages: false,
        extraMessages: reviewProjected.messages,
        summary: configReadbackVerified
          ? withInPlaceTrialSummary('trial', undefined, settledTarget, configDiff)
          : `[指挥官小队 · ${settledTarget.name} | 在对话中使用] 成员已更新，最新设定尚未核实${readbackWarning}`,
        verification: {
          outcome: 'MEMBERS_UPDATED',
          ...(configDiff ? { configDiff } : {}),
          evidence: {
            memberBotIds:
              settledTarget.kind === 'group'
                ? (settledTarget.group.memberBotIds ?? actualMemberIds)
                : actualMemberIds,
            addedNames,
            removedNames,
            rosterReviewCompleted: reviewCompleted,
            configReadbackVerified,
          },
        },
      });
    }

    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: savedFlow,
      target: settledTarget,
      mode: 'setup',
      snapshot: reviewTurn.snapshot,
      conversationId: reviewTurn.conversationId,
      conversationMode: 'setup',
      pendingRosterReview: reviewCompleted ? null : reviewState,
      activeMembers: reviewTurn.activeMembers,
      ...(!reviewCompleted && reviewTurn.snapshot.state === 'FAILED'
        ? {
            overrideActions: [
              {
                id: 'group.members',
                label: '重新通知指挥官同步最新团队分工',
                description: '小队成员已保存，但指挥官本轮分工复盘执行失败，点击补发分工同步通知',
                category: 'recovery',
                requiresUserDecision: false,
                presetInput: { params: { resumeRosterReview: true } },
                inputSpec: { kind: 'none' },
              },
              {
                id: 'target.open',
                label: '返回主工作台',
                category: 'primary',
                requiresUserDecision: true,
                inputSpec: { kind: 'none' },
              },
            ],
          }
        : {}),
      ...(!configReadbackVerified
        ? {
            summary: `[指挥官小队 · ${settledTarget.name} | 设定调教模式] 小队成员已更新${readbackWarning}`,
          }
        : {}),
      verification: {
        outcome: 'MEMBERS_UPDATED',
        ...(configDiff ? { configDiff } : {}),
        evidence: {
          memberBotIds:
            settledTarget.kind === 'group'
              ? (settledTarget.group.memberBotIds ?? actualMemberIds)
              : actualMemberIds,
          addedNames,
          removedNames,
          rosterReviewCompleted: reviewCompleted,
          configReadbackVerified,
        },
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : '通知指挥官更新分工中断';
    const liveFallback = await ctx.adapter
      .readConversationSnapshot(updatedTarget, 'setup', reviewState.conversationId, ctx.signal)
      .catch(() => undefined);
    const receipt = await finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: savedFlow,
      target: updatedTarget,
      mode: 'setup',
      snapshot: liveFallback?.snapshot ?? {
        state: 'UNKNOWN',
        runtimeStatus: 'unknown',
        sessionStatus: 'unknown',
        subagentStatus: 'idle',
        backgroundTaskRunning: false,
        messages: [],
        turnAssistantReplies: [],
        latestAssistantReply: null,
        pendingInteraction: null,
        pendingConnector: null,
        suggestions: [],
        botConversations: {},
        connectorStatuses: {},
        turnDisplayMessageIds: [],
        hasAnchoredTurn: false,
        lastEventId: null,
      },
      conversationId: reviewState.conversationId ?? liveFallback?.conversationId,
      conversationMode: 'setup',
      overrideState: 'UNKNOWN',
      pendingRosterReview: reviewState,
      summary: `小队「${updatedTarget.name}」成员名单已落库保存（共 ${actualMemberIds.length} 人），但同步指挥官分工中断：${reason}`,
      verification: {
        outcome: 'MEMBERS_UPDATED',
        evidence: {
          memberBotIds: actualMemberIds,
          addedNames,
          removedNames,
          rosterSaved: true,
          rosterReviewCompleted: false,
        },
      },
      overrideActions: [
        {
          id: 'group.members',
          label: '继续完成指挥官分工同步',
          description: reviewState.sentMessageId
            ? '分工通知已发出，继续等待指挥官回复分工方案'
            : '补发成员变更通知让指挥官重新梳理团队分工',
          category: 'recovery',
          requiresUserDecision: false,
          presetInput: { params: { resumeRosterReview: true } },
          inputSpec: { kind: 'none' },
        },
        {
          id: 'target.open',
          label: '返回主工作台',
          category: 'primary',
          requiresUserDecision: true,
          inputSpec: { kind: 'none' },
        },
      ],
    });
    return {
      ...receipt,
      state: 'UNKNOWN',
      error: {
        code: error instanceof CliError ? error.code : 'ROSTER_REVIEW_INCOMPLETE',
        message: reason,
        writeOutcomeDeterministic: true,
        retryable: true,
      },
    };
  }
}

export async function executeKbUploadAndBind(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const filePaths = [
    ...(req.input?.files ?? []),
    ...(text(params.filePath) ? [text(params.filePath)!] : []),
    ...(req.input?.text?.trim() ? [req.input.text.trim()] : []),
  ];
  const uniquePaths = [...new Set(filePaths.map((p) => resolve(p)))];

  if (uniquePaths.length === 0) {
    const view = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, existingFlow);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: view.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: view.snapshot,
      conversationId: view.conversationId,
      conversationMode: view.conversationMode,
      activeMembers: view.activeMembers,
      includeSnapshotMessages: false,
      overrideState: 'COMPLETED',
      summary: '请提供要上传到知识库的本地文件路径',
      overrideActions: [
        {
          id: 'kb.upload_and_bind',
          label: '输入本地文件路径上传并绑定知识库',
          category: 'capability',
          requiresUserDecision: true,
          inputSpec: { kind: 'text', prompt: '请输入本地文档或压缩包路径' },
        },
      ],
    });
  }

  for (const p of uniquePaths) {
    const info = await stat(p).catch(() => undefined);
    if (!info || !info.isFile() || info.size <= 0) {
      throw new CliError('INVALID_ARGUMENT', `本地文件不存在或为空文件：${p}`);
    }
  }

  let workingFlow = existingFlow;
  const live = await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);
  const botVersion = requireValidVersion(beforeTarget.effectiveBot.version, '智能体');
  const existingBoundIds = extractBoundLibraryIds(beforeTarget.effectiveBot.config);

  const pendingKb =
    workingFlow?.pendingKbUpload?.targetId === targetId ? workingFlow.pendingKbUpload : undefined;
  let explicitLibraryId = text(params.libraryId)?.trim();
  let explicitCreateNew = params.createNew === true;

  const forceNewBatch = params.forceNewBatch === true;
  let pickedCreateNewFromCard = false;
  const choiceKey = `kb.target:${targetId}`;
  if (req.input?.selected?.length || req.input?.revision) {
    const consumed = await ctx.flowStore.consumeLocalChoice({
      flowId,
      expectedKeyPrefix: choiceKey,
      expectedTargetId: targetId,
      providedRevision: req.input?.revision,
    });
    workingFlow = consumed.updatedFlow;
    const cardItems = consumed.card.items ?? [];
    const cardBoundIds = cardItems.map((i) => i.id).filter((id) => id !== 'create_new');
    if (consumed.card.resourceVersion !== botVersion || !sameStringList(cardBoundIds, existingBoundIds)) {
      throw new CliError(
        'STALE_INTERACTION',
        '智能体已绑定的知识库列表或顺序已变更，已阻止将文件写入错误的知识库，请重新选择目标库',
        { expectedVersion: consumed.card.resourceVersion, currentVersion: botVersion },
      );
    }
    const rawPick = req.input?.selected?.[0];
    if (!rawPick) {
      throw new CliError('INVALID_ARGUMENT', '请选择知识库上传目标');
    }
    const pickedId = mapTokenFromCardItems(rawPick, cardItems, '目标知识库').id;
    if (pickedId === 'create_new') {
      explicitCreateNew = true;
      pickedCreateNewFromCard = true;
    } else if (pickedId.startsWith('kl_')) {
      explicitLibraryId = pickedId;
    } else {
      throw new CliError('INVALID_ARGUMENT', '无效的知识库目标选项');
    }
  }

  const rawTargetPath = text(params.targetPath)?.trim();
  const resolveEntryPath = (localPath: string): string => {
    const name = basename(localPath);
    if (!rawTargetPath) return name;
    const stripped = rawTargetPath.replace(/^\/+|\/+$/g, '');
    if (!stripped) return name;
    if (rawTargetPath.endsWith('/') || uniquePaths.length > 1) {
      return `${stripped}/${name}`;
    }
    return stripped;
  };
  const fileSpecs = await Promise.all(
    uniquePaths.map(async (localPath) => {
      const sha256 = await sha256File(localPath);
      const entryPath = resolveEntryPath(localPath);
      return {
        localPath,
        sha256,
        entryPath,
        progressKey: `${localPath}#${sha256}@${entryPath}`,
      };
    }),
  );

  const explicitOperationId = (text(params.operationId) ?? text(params.requestId))?.trim();
  const desiredLibraryName = text(params.libraryName)?.trim() || `${beforeTarget.name} 知识库`;
  const operationKey = explicitOperationId
    ? `op:${explicitOperationId}`
    : `batch:${createHash('sha256')
        .update(
          JSON.stringify({
            targetId,
            files: [...fileSpecs]
              .map((f) => ({ path: f.localPath, sha256: f.sha256, entryPath: f.entryPath }))
              .sort((a, b) => a.path.localeCompare(b.path) || a.entryPath.localeCompare(b.entryPath)),
            libraryName: desiredLibraryName,
            createNew: explicitCreateNew,
            explicitLibraryId: explicitLibraryId ?? null,
          }),
        )
        .digest('hex')
        .slice(0, 24)}`;

  const canReusePendingKb =
    !forceNewBatch &&
    !pickedCreateNewFromCard &&
    Boolean(pendingKb?.libraryId) &&
    (!explicitLibraryId || explicitLibraryId === pendingKb?.libraryId) &&
    (pendingKb?.operationKey
      ? pendingKb.operationKey === operationKey
      : !explicitCreateNew || pendingKb?.createdNewLibrary === true);

  if (!explicitLibraryId && !explicitCreateNew && !canReusePendingKb && existingBoundIds.length > 0) {
    const allLibs = await ctx.gateway.listKnowledgeLibraries().catch(() => []);
    const libNames = new Map(
      allLibs.flatMap((l) => {
        const id = text(l.id);
        return id ? [[id, text(l.name) ?? id]] : [];
      }),
    );
    const kbOptions: ActionChoiceOption[] = [
      {
        id: 'create_new',
        label: `新建独立知识库「${text(params.libraryName)?.trim() || `${beforeTarget.name} 知识库`}」并绑定`,
        description: '不影响已有知识库，创建全新知识库存放本次上传的文件',
      },
      ...existingBoundIds.map((id) => ({
        id,
        label: `上传到已绑定知识库：${libNames.get(id) ?? id}`,
        description: `知识库 ID: ${id}`,
      })),
    ];
    const kbRev = issueOneTimeChoiceRevision(choiceKey, kbOptions, botVersion);
    const kbChoiceView = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, workingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: kbChoiceView.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: kbChoiceView.snapshot,
      conversationId: kbChoiceView.conversationId,
      conversationMode: kbChoiceView.conversationMode,
      activeMembers: kbChoiceView.activeMembers,
      includeSnapshotMessages: false,
      pendingLocalChoice: {
        key: choiceKey,
        revision: kbRev,
        targetId,
        resourceVersion: botVersion,
        items: kbOptions.map((o) => ({ id: o.id })),
      },
      summary: `当前已绑定 ${existingBoundIds.length} 个知识库，请选择要将文件上传到哪个知识库（或新建独立知识库）`,
      overrideActions: [
        {
          id: 'kb.upload_and_bind',
          label: '确认目标知识库并开始上传',
          category: 'capability',
          requiresUserDecision: true,
          presetInput: {
            files: uniquePaths,
            params: {
              ...(text(params.libraryName) ? { libraryName: text(params.libraryName) } : {}),
              ...(rawTargetPath ? { targetPath: rawTargetPath } : {}),
            },
          },
          inputSpec: {
            kind: 'choice',
            prompt: '请选择文件上传目标知识库：',
            revision: kbRev,
            multiSelect: false,
            allowOther: false,
            options: kbOptions,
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

  let libraryId = explicitLibraryId ?? (canReusePendingKb ? pendingKb?.libraryId : undefined);
  let createdNewLibrary = Boolean(
    canReusePendingKb && pendingKb?.createdNewLibrary && libraryId === pendingKb?.libraryId,
  );
  const alreadyBoundFiles = new Set(
    canReusePendingKb && libraryId && pendingKb?.libraryId === libraryId ? pendingKb.boundFiles : [],
  );

  const saveKbProgress = async (libId: string, isNew: boolean, bound: Iterable<string>) => {
    workingFlow = await ctx.flowStore.saveFlow(
      {
        flowId,
        workspaceId: beforeTarget.workspaceId ?? null,
        targetKind: beforeTarget.kind,
        targetId: beforeTarget.targetId,
        mode,
        ...(workingFlow?.setupConversationId ? { setupConversationId: workingFlow.setupConversationId } : {}),
        ...(workingFlow?.trialConversationId ? { trialConversationId: workingFlow.trialConversationId } : {}),
        pendingKbUpload: {
          targetId,
          libraryId: libId,
          operationKey,
          createdNewLibrary: isNew,
          boundFiles: [...bound],
        },
        instanceSyncIntent: {
          policy: 'ENSURE_READY',
          targetId: beforeTarget.targetId,
          originAction: 'kb.upload_and_bind',
        },
      },
      workingFlow ? { expectedFlowRevision: workingFlow.flowRevision } : {},
    );
  };

  if (!libraryId) {
    const created = await ctx.gateway.createKnowledgeLibrary(desiredLibraryName);
    libraryId = created.id;
    createdNewLibrary = true;
    await saveKbProgress(libraryId, true, alreadyBoundFiles);
  }

  const uploadedEntries: unknown[] = [];
  for (const spec of fileSpecs) {
    if (alreadyBoundFiles.has(spec.progressKey)) {
      continue;
    }
    const boundEntry = await ctx.gateway.uploadKnowledgeFile(libraryId, spec.localPath, spec.entryPath);
    uploadedEntries.push(boundEntry);
    alreadyBoundFiles.add(spec.progressKey);
    await saveKbProgress(libraryId, createdNewLibrary, alreadyBoundFiles);
  }

  const freshBot = await ctx.management.getBot(beforeTarget.effectiveBot.botId);
  const freshVersion = requireValidVersion(freshBot.version, '智能体');
  const currentBound = extractBoundLibraryIds(freshBot.config);
  if (!currentBound.includes(libraryId)) {
    const bindings = freshBot.config?.resourceBindings ?? [];
    const patched = await ctx.management.patchBot(freshBot.botId, freshVersion, {
      resourceBindings: [
        ...bindings,
        { resourceType: 'KNOWLEDGE_BASE', resourceKey: '', instanceId: libraryId },
      ],
    });
    if (!extractBoundLibraryIds(patched.config).includes(libraryId)) {
      throw new CliError(
        'OUTCOME_UNKNOWN',
        `文件已上传至知识库 ${libraryId}，但绑定到智能体未生效，请重新核对`,
      );
    }
  }

  const organizeResult = await ctx.gateway.organizeKnowledgeLibrary(libraryId);
  const commitObj = object(organizeResult.commit ?? organizeResult);
  const commitStatus = text(commitObj.status) ?? text(organizeResult.status) ?? 'submitted';
  if (commitStatus === 'failed' || commitStatus === 'error' || commitStatus === 'rejected') {
    throw new CliError(
      'BUSINESS_ERROR',
      `文件已绑定至知识库 ${libraryId}，但索引整理任务提交失败（status: ${commitStatus}），请稍后重试整理`,
      { libraryId, commitStatus, organizeResult },
    );
  }

  const afterTarget = await ctx.adapter.loadTarget(targetId);
  const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
  const indexingLabel =
    commitStatus === 'ready' || commitStatus === 'completed' || commitStatus === 'succeeded'
      ? '检索索引已就绪'
      : `正在构建检索索引（状态：${commitStatus}）`;

  const afterKbView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, workingFlow, live);
  const kbBaseSummary = `已将 ${uniquePaths.length} 个文件上传并绑定至知识库 ${libraryId}，${indexingLabel}`;
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: afterKbView.flowForReceipt,
    target: afterTarget,
    mode,
    snapshot: afterKbView.snapshot,
    conversationId: afterKbView.conversationId,
    conversationMode: afterKbView.conversationMode,
    pendingKbUpload: null,
    activeMembers: afterKbView.activeMembers,
    includeSnapshotMessages: false,
    extraMessages: [
      {
        id: `kb-bound-${libraryId}`,
        source: 'system_notice',
        role: 'assistant',
        text: `已完成知识库闭环：${createdNewLibrary ? `新建知识库 (${libraryId}) -> ` : ''}成功归档 ${uniquePaths.length} 个文件 -> 已绑定至「${afterTarget.name}」-> ${indexingLabel}。`,
      },
    ],
    summary: withInPlaceTrialSummary(mode, kbBaseSummary, afterTarget, configDiff) ?? kbBaseSummary,
    verification: {
      outcome: 'KB_BOUND_AND_INDEXING',
      ...(configDiff ? { configDiff } : {}),
      evidence: {
        libraryId,
        createdNewLibrary,
        uploadedCount: uniquePaths.length,
        commitStatus,
        uploadedEntries,
        organizeResult,
      },
    },
  });
}

export async function executeKbListOrUnbind(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const unbindChoiceKey = `kb.unbind:${targetId}`;

  if (req.action === 'kb.unbind') {
    let workingFlow = existingFlow;
    const live = await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);
    const botVersion = requireValidVersion(beforeTarget.effectiveBot.version, '智能体');
    const boundIds = extractBoundLibraryIds(beforeTarget.effectiveBot.config);

    const rawToken = (text(params.libraryId) ?? req.input?.selected?.[0] ?? req.input?.text ?? '').trim();
    const isPositional = /^opt_\d+$/.test(rawToken) || /^[1-9]\d*$/.test(rawToken);

    let libId = rawToken;
    if (isPositional || req.input?.selected || req.input?.revision) {
      const consumed = await ctx.flowStore.consumeLocalChoice({
        flowId,
        expectedKeyPrefix: unbindChoiceKey,
        expectedTargetId: targetId,
        providedRevision: req.input?.revision,
      });
      workingFlow = consumed.updatedFlow;
      const cardItems = consumed.card.items ?? [];
      if (
        consumed.card.resourceVersion !== botVersion ||
        !sameStringList(
          cardItems.map((i) => i.id),
          boundIds,
        )
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '已绑定知识库列表或顺序已变更，已拦截按旧编号解绑错误知识库，请刷新知识库列表后重试',
          { expectedVersion: consumed.card.resourceVersion, currentVersion: botVersion },
        );
      }
      libId = mapTokenFromCardItems(rawToken, cardItems, '待解绑知识库').id;
    }

    if (!libId || !libId.startsWith('kl_')) {
      throw new CliError('INVALID_ARGUMENT', '解绑知识库请提供有效的 libraryId（kl_...）');
    }

    const nextBindings = (beforeTarget.effectiveBot.config?.resourceBindings ?? []).filter(
      (b) => !(b.resourceType === 'KNOWLEDGE_BASE' && b.instanceId === libId),
    );
    await ctx.management.patchBot(beforeTarget.effectiveBot.botId, botVersion, {
      resourceBindings: nextBindings,
    });
    const afterTarget = await ctx.adapter.loadTarget(targetId);
    if (extractBoundLibraryIds(afterTarget.effectiveBot.config).includes(libId)) {
      throw new CliError('OUTCOME_UNKNOWN', `解绑知识库 ${libId} 后回读仍存在绑定关系，请重新核对`);
    }
    const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
    const unbindView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, workingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: unbindView.flowForReceipt,
      target: afterTarget,
      mode,
      snapshot: unbindView.snapshot,
      conversationId: unbindView.conversationId,
      conversationMode: unbindView.conversationMode,
      activeMembers: unbindView.activeMembers,
      includeSnapshotMessages: false,
      ...(mode === 'trial'
        ? { summary: withInPlaceTrialSummary(mode, `已解绑知识库 ${libId}`, afterTarget, configDiff) }
        : {}),
      verification: {
        outcome: 'CONFIG_SAVED',
        ...(configDiff ? { configDiff } : {}),
      },
    });
  }

  const [live, libraries] = await Promise.all([
    ctx.adapter.readConversationSnapshot(
      beforeTarget,
      mode,
      mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
      ctx.signal,
    ),
    ctx.gateway.listKnowledgeLibraries(),
  ]);
  const boundIds = extractBoundLibraryIds(beforeTarget.effectiveBot.config);
  const detailEntries: Record<string, unknown[]> = {};
  for (const id of boundIds.slice(0, 5)) {
    detailEntries[id] = await ctx.gateway.listKnowledgeEntries(id, '').catch(() => []);
  }

  const libNames = new Map(
    libraries.flatMap((l) => {
      const id = text(l.id);
      return id ? [[id, text(l.name) ?? id]] : [];
    }),
  );
  const actions: ExecutableBotAction[] = [];
  let pendingChoice:
    | {
        key: string;
        revision: string;
        targetId: string;
        resourceVersion: number | null;
        items: Array<{ id: string }>;
      }
    | undefined;

  actions.push({
    id: 'kb.upload_and_bind',
    label: '上传本地文件到知识库并绑定',
    category: 'capability',
    requiresUserDecision: true,
    inputSpec: { kind: 'text', prompt: '请输入要上传的本地文件路径' },
  });
  if (boundIds.length > 0) {
    const unbindOpts: ActionChoiceOption[] = boundIds.map((id) => ({
      id,
      label: `${libNames.get(id) ?? id} (${id})`,
    }));
    const rev = issueOneTimeChoiceRevision(
      unbindChoiceKey,
      unbindOpts,
      beforeTarget.effectiveBot.version ?? null,
    );
    pendingChoice = {
      key: unbindChoiceKey,
      revision: rev,
      targetId,
      resourceVersion: beforeTarget.effectiveBot.version ?? null,
      items: unbindOpts.map((o) => ({ id: o.id })),
    };
    actions.push({
      id: 'kb.unbind',
      label: '解绑已有知识库',
      category: 'recovery',
      requiresUserDecision: true,
      inputSpec: {
        kind: 'choice',
        prompt: '请选择要从当前智能体解绑的知识库：',
        revision: rev,
        multiSelect: false,
        allowOther: false,
        options: unbindOpts,
      },
    });
  }
  actions.push({
    id: 'target.open',
    label: '返回主工作台',
    category: 'primary',
    requiresUserDecision: true,
    inputSpec: { kind: 'none' },
  });

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow,
    target: beforeTarget,
    mode,
    snapshot: live.snapshot,
    conversationId: live.conversationId,
    conversationMode: mode,
    includeSnapshotMessages: false,
    overrideState: 'COMPLETED',
    ...(pendingChoice ? { pendingLocalChoice: pendingChoice } : {}),
    summary: `当前已绑定 ${boundIds.length} 个知识库（账号下共 ${libraries.length} 个知识库）`,
    verification: {
      outcome: 'QUERY_RESULT',
      evidence: { boundLibraryIds: boundIds, boundEntries: detailEntries, allLibraries: libraries },
    },
    overrideActions: actions,
  });
}

function validateCronSegment(segment: string, min: number, max: number, label: string): void {
  const parts = segment.split(',');
  for (const part of parts) {
    if (!part) throw new CliError('INVALID_ARGUMENT', `Cron ${label}段格式无效：${segment}`);
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) {
      throw new CliError('INVALID_ARGUMENT', `Cron ${label}段步长格式无效：${segment}`);
    }
    if (stepPart !== undefined) {
      if (!/^[1-9]\d*$/.test(stepPart) || Number(stepPart) > max - min + 1) {
        throw new CliError('INVALID_ARGUMENT', `Cron ${label}段步长超出范围：${segment}`);
      }
    }
    if (rangePart === '*') continue;
    if (!rangePart) throw new CliError('INVALID_ARGUMENT', `Cron ${label}段格式无效：${segment}`);
    if (rangePart.includes('-')) {
      const [startStr, endStr, more] = rangePart.split('-');
      if (more !== undefined || !/^\d+$/.test(startStr ?? '') || !/^\d+$/.test(endStr ?? '')) {
        throw new CliError('INVALID_ARGUMENT', `Cron ${label}段区间格式无效：${segment}`);
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < min || end > max || start > end) {
        throw new CliError(
          'INVALID_ARGUMENT',
          `Cron ${label}段数值超出允许范围 [${min}..${max}]：${segment}`,
        );
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new CliError('INVALID_ARGUMENT', `Cron ${label}段数值格式无效：${segment}`);
      }
      const val = Number(rangePart);
      if (val < min || val > max) {
        throw new CliError(
          'INVALID_ARGUMENT',
          `Cron ${label}段数值超出允许范围 [${min}..${max}]：${segment}`,
        );
      }
    }
  }
}

function parseChineseWeekdayClause(textClause: string): number[] {
  const charToDay: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 0,
    天: 0,
  };
  const days: number[] = [];
  const clauseRegex =
    /(?:每周|每星期|周|星期)([一二三四五六日天](?:[、,，\s和与及至到\-]*(?:周|星期)?[一二三四五六日天])*)/g;
  for (const match of textClause.matchAll(clauseRegex)) {
    const body = (match[1] ?? '').replace(/(?:周|星期)/g, '');
    const rangeRegex = /([一二三四五六日天])\s*[至到\-]\s*([一二三四五六日天])/g;
    let cursor = 0;
    for (const rm of body.matchAll(rangeRegex)) {
      const idx = rm.index ?? 0;
      for (const ch of body.slice(cursor, idx)) {
        if (charToDay[ch] !== undefined) days.push(charToDay[ch]!);
      }
      const startRaw = charToDay[rm[1]!]!;
      const endRaw = charToDay[rm[2]!]!;
      const start = startRaw === 0 ? 7 : startRaw;
      const end = endRaw === 0 ? 7 : endRaw;
      if (start > end) {
        throw new CliError('INVALID_ARGUMENT', `无效的星期区间：${rm[0]}`);
      }
      for (let d = start; d <= end; d++) {
        days.push(d === 7 ? 0 : d);
      }
      cursor = idx + rm[0].length;
    }
    for (const ch of body.slice(cursor)) {
      if (charToDay[ch] !== undefined) days.push(charToDay[ch]!);
    }
  }
  return days;
}

/** 支持友好时间表达（如 "daily 09:00"、"每天 09:30"、"weekly mon,wed 10:00"、"每周一、三 09:30"）与严格校验的五段 Cron。 */
export function parseFriendlyScheduleToCron(rawSchedule: string): string {
  const s = rawSchedule.trim();
  if (!s) {
    throw new CliError('INVALID_ARGUMENT', '定时周期不能为空');
  }

  const cronParts = s.split(/\s+/);
  if (cronParts.length === 5 && cronParts.every((p) => /^[0-9*,/\-]+$/.test(p))) {
    validateCronSegment(cronParts[0]!, 0, 59, '分钟');
    validateCronSegment(cronParts[1]!, 0, 23, '小时');
    validateCronSegment(cronParts[2]!, 1, 31, '日期');
    validateCronSegment(cronParts[3]!, 1, 12, '月份');
    validateCronSegment(cronParts[4]!, 0, 7, '星期');
    return cronParts.join(' ');
  }

  const lower = s.toLowerCase();
  if (lower === 'hourly' || lower === '每小时') return '0 * * * *';

  if (
    /\b(?:month|monthly|year|yearly|annual|annually|quarter|quarterly|minute|second)\b/.test(lower) ||
    /(?:每月|每年|每季|每分钟|每秒)/.test(lower)
  ) {
    throw new CliError(
      'INVALID_ARGUMENT',
      `不支持的周期关键字 "${rawSchedule}"；如需按月或自定义步长请直接传入标准五段 Cron（例如每月 1 号 09:00 为 "0 9 1 * *"）`,
    );
  }

  const timeMatch = /(\d{1,2})(?:[:：](\d{1,2})|[点时](?:(\d{1,2})分?)?)/.exec(lower);
  if (!timeMatch) {
    throw new CliError(
      'INVALID_ARGUMENT',
      `无法解析定时时间 "${rawSchedule}"；请包含明确时间（如 "每天 09:00"、"每周一、三 09:30"）或使用五段 Cron "0 9 * * 1"`,
    );
  }
  const hour = Number(timeMatch[1]);
  const minute =
    timeMatch[2] !== undefined ? Number(timeMatch[2]) : timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  ) {
    throw new CliError('INVALID_ARGUMENT', `无效的时间点（小时需在 0..23，分钟需在 0..59）：${rawSchedule}`);
  }

  const withoutTime = (
    lower.slice(0, timeMatch.index) +
    ' ' +
    lower.slice(timeMatch.index + timeMatch[0].length)
  )
    .trim()
    .replace(/\s+/g, ' ');

  if (!withoutTime || /^(?:daily|every\s+day|每天|每日)$/.test(withoutTime)) {
    return `${minute} ${hour} * * *`;
  }
  if (/^(?:weekdays|every\s+weekday|工作日|每个工作日)$/.test(withoutTime)) {
    return `${minute} ${hour} * * 1-5`;
  }
  if (/^(?:weekends|周末|每周末)$/.test(withoutTime)) {
    return `${minute} ${hour} * * 6,0`;
  }

  const cnDays = parseChineseWeekdayClause(withoutTime);
  const strippedCn = withoutTime
    .replace(
      /(?:每周|每星期|周|星期)[一二三四五六日天](?:[、,，\s和与及至到\-]*(?:周|星期)?[一二三四五六日天])*/g,
      '',
    )
    .trim();

  const enDayMap: Array<[RegExp, number]> = [
    [/\bmon(?:day)?\b/g, 1],
    [/\btue(?:s(?:day)?)?\b/g, 2],
    [/\bwed(?:nesday)?\b/g, 3],
    [/\bthu(?:r(?:s(?:day)?)?)?\b/g, 4],
    [/\bfri(?:day)?\b/g, 5],
    [/\bsat(?:urday)?\b/g, 6],
    [/\bsun(?:day)?\b/g, 0],
  ];
  const enDays: number[] = [];
  let strippedRest = strippedCn.replace(/\b(?:weekly|every|on)\b/g, '').trim();
  for (const [re, num] of enDayMap) {
    if (re.test(strippedRest)) {
      enDays.push(num);
      strippedRest = strippedRest.replace(re, '').trim();
    }
  }
  strippedRest = strippedRest
    .replace(/^[,，、\s和与及and]+|[,，、\s和与及and]+$/g, '')
    .replace(/[,，、\s]+/g, '');

  const allDays = [...new Set([...cnDays, ...enDays])];
  if (allDays.length > 0 && strippedRest.length === 0) {
    return `${minute} ${hour} * * ${allDays.join(',')}`;
  }

  throw new CliError(
    'INVALID_ARGUMENT',
    `无法识别的定时周期 "${rawSchedule}"；支持如 "每天 09:00"、"每周一、三 09:30"、"工作日 18:00"、"weekly mon,wed 10:00" 或五段 Cron "0 9 * * 1"`,
  );
}

export async function executeRoutineAction(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const bot = beforeTarget.effectiveBot;
  const allRoutines = bot.config?.routines ?? [];
  const visibleRoutines = allRoutines.filter((r) => !isSystemInternalRoutine(r));

  const buildRoutineBaseOptions = (routines: BotRoutineSummary[]): ActionChoiceOption[] =>
    routines.map((r, idx) => ({
      id: `opt_${idx}`,
      label: `${r.name || r.key} [${r.enabled !== false ? '已启用' : '已暂停'}]`,
      description: formatRoutineScheduleSummary(r),
    }));

  const routineChoiceKey = `routine.select:${bot.botId}`;

  if (req.action === 'routine.list') {
    const live = await ctx.adapter.readConversationSnapshot(
      beforeTarget,
      mode,
      mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
      ctx.signal,
    );
    const routineLines =
      visibleRoutines.length === 0
        ? '当前尚未配置定时例行任务。'
        : visibleRoutines
            .map(
              (r, i) =>
                `${i + 1}. [${r.enabled !== false ? '已启用' : '已暂停'}] ${r.name || r.key} — ${formatRoutineScheduleSummary(r)}\n   执行内容：${(r.instructions ?? '').slice(0, 100)}`,
            )
            .join('\n');
    const actions: ExecutableBotAction[] = [];
    let pendingChoice:
      | {
          key: string;
          revision: string;
          targetId: string;
          resourceVersion: number | null;
          items: Array<{ id: string }>;
        }
      | undefined;

    actions.push(
      {
        id: 'routine.save',
        label: '直接新增一条定时例行任务',
        description: '按“任务名称 | 执行时间（如每天 09:00 或每周一、三 09:30） | 任务指令”格式直接保存',
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: {
          kind: 'text',
          prompt: '请输入：任务名称 | 执行周期（如 每天 09:00 或 每周一、三 09:30） | 任务具体指令',
        },
      },
      {
        id: 'setup.send',
        label: '和智能体对话商量定时任务方案',
        description: '在设定对话中让智能体帮你一起规划任务内容与推送频率',
        category: 'primary',
        requiresUserDecision: true,
        inputSpec: { kind: 'text', prompt: '请描述你想让它定期自动做什么事' },
      },
    );
    if (visibleRoutines.length > 0) {
      const baseOpts = buildRoutineBaseOptions(visibleRoutines);
      const sharedRev = issueOneTimeChoiceRevision(routineChoiceKey, baseOpts, bot.version ?? null);
      pendingChoice = {
        key: routineChoiceKey,
        revision: sharedRev,
        targetId,
        resourceVersion: bot.version ?? null,
        items: visibleRoutines.map((r) => ({ id: r.key || r.routineId || '' })),
      };
      actions.push(
        {
          id: 'routine.toggle',
          label: '启用 / 暂停已有定时任务',
          category: 'capability',
          requiresUserDecision: true,
          inputSpec: {
            kind: 'choice',
            prompt: '请选择要切换启用/暂停状态的任务：',
            revision: sharedRev,
            multiSelect: false,
            allowOther: false,
            options: baseOpts,
          },
        },
        {
          id: 'routine.delete',
          label: '删除已有定时任务',
          category: 'recovery',
          requiresUserDecision: true,
          inputSpec: {
            kind: 'choice',
            prompt: '请选择要删除的定时任务：',
            revision: sharedRev,
            multiSelect: false,
            allowOther: false,
            options: baseOpts,
          },
        },
      );
    }
    actions.push({
      id: 'target.open',
      label: '返回主工作台',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    });

    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      overrideState: 'COMPLETED',
      ...(pendingChoice ? { pendingLocalChoice: pendingChoice } : {}),
      extraMessages: [
        {
          id: 'routine-list-summary',
          source: 'system_notice',
          role: 'assistant',
          text: routineLines,
        },
      ],
      summary: `当前共有 ${visibleRoutines.length} 个定时例行任务`,
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { routines: visibleRoutines },
      },
      overrideActions: actions,
    });
  }

  let workingFlow = existingFlow;
  const live = await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);
  const botVersion = requireValidVersion(bot.version, '智能体');
  const beforeList = bot.config?.routines;
  if (!Array.isArray(beforeList)) {
    throw new CliError('PROTOCOL_ERROR', '缺少完整定时任务列表快照，未执行修改');
  }

  if (req.action === 'routine.toggle' || req.action === 'routine.delete') {
    const explicitParamKey = text(params.key)?.trim();
    const explicitParamRoutineId = text(params.routineId)?.trim();
    const rawToken = (
      explicitParamKey ??
      explicitParamRoutineId ??
      req.input?.selected?.[0] ??
      req.input?.text ??
      ''
    ).trim();
    if (!rawToken) {
      throw new CliError('INVALID_ARGUMENT', '请指定要操作的定时任务 key、routineId 或选择项');
    }
    const isPositional = /^opt_\d+$/.test(rawToken) || /^[1-9]\d*$/.test(rawToken);
    const usedChoiceCard = Boolean(
      !explicitParamKey &&
      !explicitParamRoutineId &&
      (isPositional || req.input?.selected || req.input?.revision),
    );
    let lookupToken = rawToken;
    if (usedChoiceCard) {
      const consumed = await ctx.flowStore.consumeLocalChoice({
        flowId,
        expectedKeyPrefix: routineChoiceKey,
        expectedTargetId: targetId,
        providedRevision: req.input?.revision,
      });
      workingFlow = consumed.updatedFlow;
      const cardItems = consumed.card.items ?? [];
      const liveIds = visibleRoutines.map((r) => r.key || r.routineId || '');
      if (
        consumed.card.resourceVersion !== botVersion ||
        !sameStringList(
          cardItems.map((i) => i.id),
          liveIds,
        )
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '定时任务列表或顺序已在其他端更新，已阻止按旧编号修改错误任务，请重新打开任务列表',
          { expectedVersion: consumed.card.resourceVersion, currentVersion: botVersion },
        );
      }
      lookupToken = mapTokenFromCardItems(rawToken, cardItems, '定时任务').id;
    }

    const reservedHit = beforeList.find(
      (r) => isSystemInternalRoutine(r) && (r.key === lookupToken || r.routineId === lookupToken),
    );
    if (reservedHit) {
      throw new CliError('INVALID_ARGUMENT', `任务 "${lookupToken}" 为系统内部保留任务，禁止修改或删除`);
    }

    let matched: BotRoutineSummary | undefined;
    if (explicitParamKey) {
      matched = visibleRoutines.find((r) => r.key === explicitParamKey);
    } else if (explicitParamRoutineId) {
      matched = visibleRoutines.find((r) => r.routineId === explicitParamRoutineId);
    } else if (usedChoiceCard) {
      // 选择卡仅按其签发时的稳定主键（key || routineId）精确定位，绝不按 name 模糊命中其他重名任务
      matched = visibleRoutines.find((r) => (r.key || r.routineId || '') === lookupToken);
    } else {
      const idMatches = visibleRoutines.filter((r) => r.key === lookupToken || r.routineId === lookupToken);
      if (idMatches.length === 1) {
        matched = idMatches[0];
      } else if (idMatches.length > 1) {
        throw new CliError(
          'AMBIGUOUS_INTERACTION',
          `存在多个标识为 "${lookupToken}" 的定时任务，请刷新任务列表选择`,
        );
      } else {
        const nameMatches = visibleRoutines.filter((r) => r.name === lookupToken);
        if (nameMatches.length > 1) {
          throw new CliError(
            'AMBIGUOUS_INTERACTION',
            `存在多个名称为「${lookupToken}」的定时任务，请打开定时任务列表按唯一编号选择或显式指定 key`,
          );
        }
        matched = nameMatches[0];
      }
    }
    if (!matched) {
      throw new CliError('INVALID_ARGUMENT', '未找到指定的定时例行任务，请先查看最新任务列表');
    }

    const targetEnabled =
      req.action === 'routine.toggle'
        ? typeof params.enabled === 'boolean'
          ? params.enabled
          : matched.enabled === false
        : undefined;

    const nextRoutines =
      req.action === 'routine.delete'
        ? beforeList.filter((r) => r !== matched)
        : beforeList.map((r) => (r === matched ? { ...r, enabled: targetEnabled } : r));

    await ctx.management.patchBot(bot.botId, botVersion, { routines: nextRoutines });
    const afterTarget = await ctx.adapter.loadTarget(targetId);
    const afterList = afterTarget.effectiveBot.config?.routines ?? [];
    const findAfter = () =>
      afterList.find(
        (r) =>
          (matched.key && r.key === matched.key) || (matched.routineId && r.routineId === matched.routineId),
      );

    if (req.action === 'routine.delete') {
      if (findAfter()) {
        throw new CliError(
          'OUTCOME_UNKNOWN',
          `删除定时任务「${matched.name || matched.key}」后回读仍存在，请核对状态`,
        );
      }
    } else {
      const verifiedItem = findAfter();
      if (!verifiedItem || Boolean(verifiedItem.enabled !== false) !== Boolean(targetEnabled)) {
        throw new CliError(
          'OUTCOME_UNKNOWN',
          `定时任务「${matched.name || matched.key}」启停切换后回读状态不一致，请重新查询确认`,
        );
      }
    }

    const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
    const actionSummary =
      req.action === 'routine.delete'
        ? `已删除定时任务「${matched.name || matched.key}」`
        : `已将定时任务「${matched.name || matched.key}」切换为${targetEnabled ? '已启用' : '已暂停'}`;
    const routineModView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, workingFlow, live);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: routineModView.flowForReceipt,
      target: afterTarget,
      mode,
      snapshot: routineModView.snapshot,
      conversationId: routineModView.conversationId,
      conversationMode: routineModView.conversationMode,
      activeMembers: routineModView.activeMembers,
      includeSnapshotMessages: false,
      summary: withInPlaceTrialSummary(mode, actionSummary, afterTarget, configDiff) ?? actionSummary,
      verification: {
        outcome: 'ROUTINE_VERIFIED',
        ...(configDiff ? { configDiff } : {}),
        evidence: {
          operation: req.action === 'routine.delete' ? 'DELETED' : 'TOGGLED',
          routineKey: matched.key ?? null,
          routineId: matched.routineId ?? null,
          ...(targetEnabled !== undefined ? { enabled: targetEnabled } : {}),
        },
      },
    });
  }

  // routine.save
  let rName = text(params.name)?.trim() ?? '';
  let scheduleRaw = (text(params.cron) ?? text(params.schedule) ?? '').trim();
  let rInstructions = text(params.instructions)?.trim() ?? '';
  const timeZone = text(params.timeZone)?.trim() || 'Asia/Shanghai';

  if ((!rName || !scheduleRaw || !rInstructions) && req.input?.text?.includes('|')) {
    const segs = req.input.text.split('|').map((s) => s.trim());
    if (segs.length >= 3) {
      rName ||= segs[0]!;
      scheduleRaw ||= segs[1]!;
      rInstructions ||= segs.slice(2).join(' | ');
    }
  }
  if (!rName || !scheduleRaw || !rInstructions) {
    throw new CliError(
      'INVALID_ARGUMENT',
      '新增定时任务需要提供名称、执行周期与具体指令（例如："早报汇总 | 每天 09:00 | 汇总行业最新动态"）',
    );
  }
  const cronExpression = parseFriendlyScheduleToCron(scheduleRaw);
  const explicitKey = text(params.key)?.trim();
  const autoKey =
    'sched_' +
    createHash('sha256').update(`${rName}:${cronExpression}:${rInstructions}`).digest('hex').slice(0, 12);
  const key = explicitKey || autoKey;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
    throw new CliError('INVALID_ARGUMENT', '任务标识 key 只能包含 1-64 位字母、数字、下划线或连字符');
  }
  if (key === 'bot-connector') {
    throw new CliError('INVALID_ARGUMENT', '任务标识 "bot-connector" 为系统内部保留任务，禁止创建或覆盖');
  }

  const existingIdx = beforeList.findIndex((r) => r.key === key);
  if (existingIdx >= 0 && isSystemInternalRoutine(beforeList[existingIdx]!)) {
    throw new CliError('INVALID_ARGUMENT', `任务标识 "${key}" 为系统保留任务，禁止覆盖修改`);
  }

  const desiredEnabled = params.enabled !== false;
  const prevRoutine = existingIdx >= 0 ? beforeList[existingIdx]! : undefined;
  const newItem: BotRoutineSummary = {
    ...(prevRoutine ?? {}),
    key,
    routineId: prevRoutine?.routineId ?? '',
    name: rName,
    instructions: rInstructions,
    triggerType: 'SCHEDULE',
    cronExpression,
    timeZone,
    enabled: desiredEnabled,
  };
  const nextRoutines =
    existingIdx >= 0 ? beforeList.map((r, i) => (i === existingIdx ? newItem : r)) : [...beforeList, newItem];

  await ctx.management.patchBot(bot.botId, botVersion, { routines: nextRoutines });
  const afterTarget = await ctx.adapter.loadTarget(targetId);
  const afterList = afterTarget.effectiveBot.config?.routines ?? [];
  const savedItem = afterList.find((r) => r.key === key);
  if (
    !savedItem?.routineId ||
    savedItem.triggerType !== 'SCHEDULE' ||
    savedItem.cronExpression?.trim() !== cronExpression ||
    (savedItem.timeZone?.trim() || 'Asia/Shanghai') !== timeZone ||
    Boolean(savedItem.enabled !== false) !== desiredEnabled
  ) {
    throw new CliError(
      'OUTCOME_UNKNOWN',
      '定时任务写入后回读的 routineId、Cron 周期、时区或启用状态与请求不一致，请查询任务列表核对',
      { retryable: false, expected: newItem, actual: savedItem ?? null },
    );
  }
  for (const prev of beforeList) {
    if (prev.key && prev.key !== key && !afterList.some((r) => r.key === prev.key)) {
      throw new CliError(
        'OUTCOME_UNKNOWN',
        `保存任务「${rName}」后检测到原有任务「${prev.name || prev.key}」缺失，请立即核对配置`,
        { retryable: false },
      );
    }
  }

  const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
  const actualEnabled = savedItem.enabled !== false;
  const routineSaveSummary = `已保存并${actualEnabled ? '启用' : '设为暂停'}定时任务「${savedItem.name || rName}」：${formatRoutineScheduleSummary(savedItem)}`;
  const routineSaveView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, workingFlow, live);
  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: routineSaveView.flowForReceipt,
    target: afterTarget,
    mode,
    snapshot: routineSaveView.snapshot,
    conversationId: routineSaveView.conversationId,
    conversationMode: routineSaveView.conversationMode,
    activeMembers: routineSaveView.activeMembers,
    includeSnapshotMessages: false,
    summary: withInPlaceTrialSummary(mode, routineSaveSummary, afterTarget, configDiff) ?? routineSaveSummary,
    verification: {
      outcome: 'ROUTINE_VERIFIED',
      ...(configDiff ? { configDiff } : {}),
      evidence: { routine: savedItem, totalRoutines: afterList.length },
    },
  });
}

export async function executeSkillOrMemoryOrDesktopOrFiles(
  ctx: BotExecutionContext,
  flowId: string,
  existingFlow: PersistedBotFlow | undefined,
  targetId: string,
  mode: BotConversationMode,
  req: BotActionRequest,
): Promise<BotFlowReceipt> {
  const beforeTarget = await ctx.adapter.loadTarget(targetId);
  const params = object(req.input?.params);
  const bot = beforeTarget.effectiveBot;
  const live = await ctx.adapter.readConversationSnapshot(
    beforeTarget,
    mode,
    mode === 'trial' ? existingFlow?.trialConversationId : existingFlow?.setupConversationId,
    ctx.signal,
  );

  // 1. 云电脑检查
  if (req.action === 'desktop.inspect') {
    const enabled = Boolean(bot.config?.cloudComputer?.enabled);
    const workspaceUrl = factoryWorkspaceUrl(ctx.endpoint, beforeTarget.kind, beforeTarget.targetId);
    if (!enabled) {
      return finalizeTargetReceipt(ctx, {
        flowId,
        existingFlow,
        target: beforeTarget,
        mode,
        snapshot: live.snapshot,
        conversationId: live.conversationId,
        conversationMode: mode,
        includeSnapshotMessages: false,
        overrideState: 'COMPLETED',
        summary: '当前尚未开启云电脑能力，可直接一键开启',
        overrideActions: [
          {
            id: 'config.patch',
            label: '立即开启云电脑能力',
            category: 'capability',
            requiresUserDecision: true,
            presetInput: { params: { cloudComputerEnabled: true } },
            inputSpec: { kind: 'none' },
          },
          {
            id: 'target.open',
            label: '返回主工作台',
            category: 'primary',
            requiresUserDecision: true,
            inputSpec: { kind: 'none' },
          },
        ],
      });
    }

    const runtimeConv = await ctx.adapter.resolveRuntimeConversation(
      beforeTarget,
      mode,
      live.conversationId,
      ctx.signal,
    );
    let desktopUrl: string | null = null;
    let expiresAt: string | undefined;
    let reason: string | undefined;
    if (!runtimeConv.conversationId) {
      reason = '当前模式下尚无活跃会话；发起对话或打开网页工作台后云电脑会自动唤醒。';
    } else {
      try {
        const access = await ctx.gateway.getDesktopAccess(runtimeConv.botId, runtimeConv.conversationId, {
          groupId: runtimeConv.groupId,
          trialTargetId: runtimeConv.trialTargetId,
          signal: ctx.signal,
        });
        desktopUrl = access.desktopUrl;
        expiresAt = access.expiresAt;
      } catch (error) {
        if (error instanceof CliError && [404, 409].includes(Number(error.details.httpStatus))) {
          reason = '当前会话云电脑尚未唤醒（智能体执行桌面操作或打开网页工作台云电脑面板后会自动唤醒）。';
        } else {
          throw error;
        }
      }
    }

    const msgText = desktopUrl
      ? `云电脑实时画面直达链接（只读观看/扫码）：\n${desktopUrl}\n如需鼠标键盘交互接管，请打开工作台点击「接管」：\n${workspaceUrl}`
      : `${reason}\n网页工作台地址：${workspaceUrl}`;

    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      extraMessages: [{ id: 'desktop-info', source: 'system_notice', role: 'assistant', text: msgText }],
      summary: desktopUrl ? '已获取云电脑实时画面直达链接' : (reason ?? '云电脑待唤醒'),
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { enabled: true, desktopActive: Boolean(desktopUrl), desktopUrl, expiresAt, workspaceUrl },
      },
    });
  }

  // 2. 运行期产物文件与签名下载
  if (req.action === 'files.list') {
    const page = await ctx.gateway.listBotFiles(bot.botId, {
      limit: 30,
      cursor: text(params.cursor),
      ...(beforeTarget.kind === 'group' ? { groupId: beforeTarget.targetId } : {}),
      trialTargetId: mode === 'trial' ? beforeTarget.targetId : undefined,
    });
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      summary: `共读取到 ${(page.data ?? []).length} 个运行期文件`,
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { files: page.data ?? [], nextCursor: page.next_cursor ?? null },
      },
    });
  }

  if (req.action === 'files.download') {
    const fileId = text(params.fileId) ?? req.input?.text?.trim();
    if (!fileId) throw new CliError('INVALID_ARGUMENT', '获取产物下载链接需提供 fileId');
    const signed = await ctx.gateway.botFileDownloadUrl(
      fileId,
      mode === 'trial' ? beforeTarget.targetId : undefined,
    );
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      extraMessages: [
        {
          id: `file-dl-${fileId}`,
          source: 'system_notice',
          role: 'assistant',
          text: `文件「${signed.filename ?? fileId}」临时签名下载链接（有效期至 ${signed.expires_at}）：\n${signed.url}`,
        },
      ],
      summary: `已生成产物文件 ${signed.filename ?? fileId} 的签名下载链接`,
      verification: {
        outcome: 'QUERY_RESULT',
        evidence: { fileId, ...signed },
      },
    });
  }

  // 3. 记忆列表、删除与一键撤销（写操作统一复用 setup 空闲并发护栏）
  const resolveMemoryStoreId = () =>
    bot.config?.resourceBindings?.find((b) => b.resourceType === 'MEMORY' && b.resourceKey === 'bot')
      ?.instanceId ??
    bot.config?.runtimeBinding?.memoryStoreId ??
    bot.config?.memory?.storeId;
  const memChoiceKey = `memory.delete:${targetId}`;

  if (req.action === 'memory.undo') {
    const activeSetup = await assertIdleForDirectWrite(ctx, beforeTarget, existingFlow);
    const cardId = text(params.cardId) ?? req.input?.text?.trim();
    const runtimeConv = await ctx.adapter.resolveRuntimeConversation(
      beforeTarget,
      'setup',
      activeSetup.conversationId ?? existingFlow?.setupConversationId,
      ctx.signal,
    );
    if (!cardId || !runtimeConv.conversationId) {
      throw new CliError('INVALID_ARGUMENT', '撤销共享记忆需提供 cardId 且当前存在设定会话');
    }
    const matchingCardMsg = activeSetup.snapshot.messages.find(
      (m) => !m.readOnlyLegacy && m.sharedMemory?.cardId === cardId,
    );
    if (!matchingCardMsg?.sharedMemory) {
      throw new CliError(
        'STALE_INTERACTION',
        `当前活跃设定会话（${runtimeConv.conversationId}）中未找到可撤销的共享记忆卡 ${cardId}（旧历史只读会话中的记忆卡不支持跨会话撤销）`,
        { cardId, conversationId: runtimeConv.conversationId },
      );
    }
    if (
      matchingCardMsg.sharedMemory.sourceConversationId &&
      matchingCardMsg.sharedMemory.sourceConversationId !== runtimeConv.conversationId
    ) {
      throw new CliError('STALE_INTERACTION', '该共享记忆卡归属于其他会话，已拦截跨会话撤销操作', {
        cardId,
        cardConversationId: matchingCardMsg.sharedMemory.sourceConversationId,
        currentConversationId: runtimeConv.conversationId,
      });
    }
    if (matchingCardMsg.sharedMemory.undone) {
      throw new CliError('STALE_INTERACTION', `共享记忆卡 ${cardId} 已被撤销，无需重复操作`, { cardId });
    }
    await ctx.gateway.undoSharedMemory(runtimeConv.botId, runtimeConv.conversationId, cardId);
    const refreshed = await ctx.adapter.readConversationSnapshot(
      beforeTarget,
      'setup',
      runtimeConv.conversationId,
      ctx.signal,
      { includeLegacyFallback: false },
    );
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode: 'setup',
      snapshot: refreshed.snapshot,
      conversationId: refreshed.conversationId ?? runtimeConv.conversationId,
      conversationMode: 'setup',
      includeSnapshotMessages: false,
      summary: '已撤销刚才写入的共享偏好记忆',
      verification: { outcome: 'MEMORY_UPDATED', evidence: { undoneCardId: cardId } },
    });
  }

  if (req.action === 'memory.delete') {
    let workingFlow = existingFlow;
    const setupLive = await assertIdleForDirectWrite(ctx, beforeTarget, workingFlow);
    const storeId = resolveMemoryStoreId();
    if (!storeId) {
      throw new CliError('INVALID_ARGUMENT', '当前智能体尚未初始化共享记忆库');
    }

    const rawToken = (text(params.memoryId) ?? req.input?.selected?.[0] ?? req.input?.text ?? '').trim();
    const isPositional = /^opt_\d+$/.test(rawToken) || /^[1-9]\d*$/.test(rawToken);
    let memoryId = rawToken;
    let expectedSha256 = text(params.expectedSha256)?.trim();

    if (isPositional || req.input?.selected || req.input?.revision) {
      const consumed = await ctx.flowStore.consumeLocalChoice({
        flowId,
        expectedKeyPrefix: memChoiceKey,
        expectedTargetId: targetId,
        providedRevision: req.input?.revision,
      });
      workingFlow = consumed.updatedFlow;
      const cardItems = consumed.card.items ?? [];
      const liveEntries = await ctx.gateway.listMemories(bot.botId, storeId);
      if (
        !sameStringList(
          cardItems.map((i) => i.id),
          liveEntries.map((e) => e.id),
        )
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '共享记忆条目列表或顺序已变更，已阻止按旧编号误删错误记忆，请刷新列表后重试',
        );
      }
      const matchedItem = mapTokenFromCardItems(rawToken, cardItems, '记忆条目');
      const liveEntry = liveEntries.find((e) => e.id === matchedItem.id);
      if (
        matchedItem.sha256 &&
        liveEntry?.content_sha256 &&
        matchedItem.sha256 !== liveEntry.content_sha256
      ) {
        throw new CliError(
          'STALE_INTERACTION',
          '所选记忆条目内容已被更新，已拦截删除，请刷新记忆列表确认后再操作',
        );
      }
      memoryId = matchedItem.id;
      expectedSha256 ||= matchedItem.sha256 ?? liveEntry?.content_sha256;
    }

    if (!memoryId) {
      throw new CliError('INVALID_ARGUMENT', '删除记忆条目需提供有效的 memoryId');
    }
    await ctx.gateway.deleteMemory(bot.botId, storeId, memoryId, expectedSha256);
    const memDelView = await resolveViewSnapshotForMode(ctx, beforeTarget, mode, workingFlow, setupLive);
    const memDelSummary = `已删除共享记忆条目 ${memoryId}`;
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: memDelView.flowForReceipt,
      target: beforeTarget,
      mode,
      snapshot: memDelView.snapshot,
      conversationId: memDelView.conversationId,
      conversationMode: memDelView.conversationMode,
      activeMembers: memDelView.activeMembers,
      includeSnapshotMessages: false,
      summary: withInPlaceTrialSummary(mode, memDelSummary, beforeTarget) ?? memDelSummary,
      verification: {
        outcome: 'MEMORY_UPDATED',
        evidence: { deletedMemoryId: memoryId, ...(expectedSha256 ? { expectedSha256 } : {}) },
      },
    });
  }

  if (req.action === 'memory.list') {
    const storeId = resolveMemoryStoreId();
    const entries = storeId ? await ctx.gateway.listMemories(bot.botId, storeId) : [];
    const memText =
      entries.length === 0
        ? '当前暂无已落库的共享偏好记忆条目。'
        : entries.map((e, idx) => `${idx + 1}. [${e.id}] ${e.content}`).join('\n');
    const memActions: ExecutableBotAction[] = [];
    let pendingChoice:
      | {
          key: string;
          revision: string;
          targetId: string;
          items: Array<{ id: string; sha256?: string }>;
        }
      | undefined;
    if (entries.length > 0) {
      const memOpts: ActionChoiceOption[] = entries.map((e) => ({
        id: e.id,
        label: e.content.slice(0, 80),
        description: e.id,
      }));
      const rev = issueOneTimeChoiceRevision(memChoiceKey, memOpts);
      pendingChoice = {
        key: memChoiceKey,
        revision: rev,
        targetId,
        items: entries.map((e) => ({
          id: e.id,
          ...(e.content_sha256 ? { sha256: e.content_sha256 } : {}),
        })),
      };
      memActions.push({
        id: 'memory.delete',
        label: '删除选定的共享偏好记忆条目',
        category: 'recovery',
        requiresUserDecision: true,
        inputSpec: {
          kind: 'choice',
          prompt: '请选择要删除的记忆条目：',
          revision: rev,
          multiSelect: false,
          allowOther: false,
          options: memOpts,
        },
      });
    }
    memActions.push({
      id: 'target.open',
      label: '返回主工作台',
      category: 'primary',
      requiresUserDecision: true,
      inputSpec: { kind: 'none' },
    });
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      overrideState: 'COMPLETED',
      ...(pendingChoice ? { pendingLocalChoice: pendingChoice } : {}),
      extraMessages: [{ id: 'memory-list', source: 'system_notice', role: 'assistant', text: memText }],
      summary: `共读取到 ${entries.length} 条共享偏好记忆`,
      verification: { outcome: 'QUERY_RESULT', evidence: { storeId: storeId ?? null, entries } },
      overrideActions: memActions,
    });
  }

  // 4. 自定义技能包上传、下载与查看
  if (req.action === 'skill.upload') {
    const setupLive = await assertIdleForDirectWrite(ctx, beforeTarget, existingFlow);
    const botVersion = requireValidVersion(bot.version, '智能体');
    let key = text(params.key)?.trim() ?? '';
    let sName = text(params.name)?.trim() ?? '';
    let zipPath = text(params.zipFilePath) ?? req.input?.files?.[0] ?? '';

    if ((!key || !zipPath) && req.input?.text?.includes('|')) {
      const segs = req.input.text.split('|').map((s) => s.trim());
      if (segs.length >= 3) {
        key ||= segs[0]!;
        sName ||= segs[1]!;
        zipPath ||= segs.slice(2).join('|').trim();
      } else if (segs.length === 2) {
        key ||= segs[0]!;
        sName ||= segs[0]!;
        zipPath ||= segs[1]!;
      }
    } else if (!zipPath && req.input?.text?.trim()) {
      zipPath = req.input.text.trim();
    }
    sName ||= key;

    if (!zipPath || !key || !sName) {
      throw new CliError(
        'INVALID_ARGUMENT',
        '上传多文件自定义技能包需提供 key、name 与 .zip 本地文件路径（或按 "技能key | 技能名称 | /path/to/skill.zip" 输入）',
      );
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
      throw new CliError(
        'INVALID_ARGUMENT',
        '技能标识 key 仅允许包含 1-64 位字母、数字、下划线或连字符（不含点号）',
      );
    }
    const saved = await ctx.gateway.uploadSkillPackage(bot.botId, {
      key,
      name: sName,
      enabled: params.enabled !== false,
      zipFilePath: zipPath,
      expectedVersion: botVersion,
    });
    const afterTarget = await ctx.adapter.loadTarget(targetId);
    const configDiff = computeBotConfigDiff(beforeTarget, afterTarget);
    const skillView = await resolveViewSnapshotForMode(ctx, afterTarget, mode, existingFlow, setupLive);
    const skillSummaryMsg = `已上传并保存自定义技能包「${sName}」（${key}）`;
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: skillView.flowForReceipt,
      target: afterTarget,
      mode,
      snapshot: skillView.snapshot,
      conversationId: skillView.conversationId,
      conversationMode: skillView.conversationMode,
      activeMembers: skillView.activeMembers,
      includeSnapshotMessages: false,
      summary: withInPlaceTrialSummary(mode, skillSummaryMsg, afterTarget, configDiff) ?? skillSummaryMsg,
      verification: {
        outcome: 'SKILL_SAVED',
        ...(configDiff ? { configDiff } : {}),
        evidence: saved,
      },
    });
  }

  const skills = bot.config?.skills ?? [];
  const skillChoiceKey = `skills:${targetId}`;

  let workingFlow = existingFlow;
  const resolveSkillSelection = async (raw: string | undefined): Promise<string | undefined> => {
    const trimmed = raw?.trim();
    if (!trimmed && !req.input?.revision) return undefined;
    const isPos = Boolean(trimmed && (/^opt_\d+$/.test(trimmed) || /^[1-9]\d*$/.test(trimmed)));
    if (isPos || req.input?.selected || req.input?.revision) {
      const consumed = await ctx.flowStore.consumeLocalChoice({
        flowId,
        expectedKeyPrefix: skillChoiceKey,
        expectedTargetId: targetId,
        providedRevision: req.input?.revision,
      });
      workingFlow = consumed.updatedFlow;
      const cardItems = consumed.card.items ?? [];
      if (
        !sameStringList(
          cardItems.map((i) => i.id),
          skills.map((s) => s.key),
        )
      ) {
        throw new CliError('STALE_INTERACTION', '自定义技能列表已发生变更，请刷新技能列表后再选择');
      }
      return mapTokenFromCardItems(trimmed ?? '', cardItems, '自定义技能').id;
    }
    return trimmed;
  };

  if (req.action === 'skill.download') {
    const skillKey = await resolveSkillSelection(
      text(params.skillKey) ?? req.input?.selected?.[0] ?? req.input?.text,
    );
    if (!skillKey || !/^[A-Za-z0-9._-]{1,80}$/.test(skillKey)) {
      throw new CliError('INVALID_ARGUMENT', '导出技能包需提供合法的单个技能标识 skillKey');
    }
    const outputPath = text(params.outputPath)?.trim() || resolve(process.cwd(), `${skillKey}.zip`);
    const overwrite = params.overwrite === true;
    const exported = await ctx.gateway.downloadSkillPackage(bot.botId, skillKey, outputPath, overwrite);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: workingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      summary: `已导出自定义技能包至 ${exported.savedPath}（${exported.sizeBytes} 字节）`,
      verification: { outcome: 'QUERY_RESULT', evidence: exported },
    });
  }

  // skill.inspect
  const skillKey = await resolveSkillSelection(text(params.skillKey) ?? req.input?.selected?.[0]);
  const filePath = text(params.filePath)?.trim();
  if (skillKey) {
    const detail = filePath
      ? await ctx.gateway.readSkillFile(
          bot.botId,
          skillKey,
          filePath,
          typeof params.offset === 'number' ? params.offset : 0,
        )
      : await ctx.gateway.readSkill(bot.botId, skillKey);
    return finalizeTargetReceipt(ctx, {
      flowId,
      existingFlow: workingFlow,
      target: beforeTarget,
      mode,
      snapshot: live.snapshot,
      conversationId: live.conversationId,
      conversationMode: mode,
      includeSnapshotMessages: false,
      summary: `已读取自定义技能「${skillKey}」${filePath ? ` 文件 ${filePath}` : ''}`,
      verification: { outcome: 'QUERY_RESULT', evidence: { skillKey, filePath, detail } },
    });
  }

  const skillSummary =
    skills.length === 0
      ? '当前暂无自定义技能（可在设定对话中直接让智能体编写新技能，或上传 .zip 多文件技能包）。'
      : skills
          .map(
            (s, i) =>
              `${i + 1}. [${s.enabled !== false ? '已启用' : '已停用'}] ${s.name || s.key} (key: ${s.key}, 文件数: ${s.fileCount ?? s.files?.length ?? 1})`,
          )
          .join('\n');

  const skillActions: ExecutableBotAction[] = [];
  let pendingSkillChoice:
    | {
        key: string;
        revision: string;
        targetId: string;
        resourceVersion: number | null;
        items: Array<{ id: string }>;
      }
    | undefined;

  skillActions.push({
    id: 'skill.upload',
    label: '上传本地 .zip 自定义技能包',
    description: '按“技能key | 技能名称 | 本地.zip路径”格式导入或更新自定义技能包',
    category: 'capability',
    requiresUserDecision: true,
    inputSpec: {
      kind: 'text',
      prompt: '请输入：技能key | 技能名称 | 本地 .zip 技能包路径',
    },
  });
  if (skills.length > 0) {
    const skillOpts: ActionChoiceOption[] = skills.map((s, idx) => ({
      id: `opt_${idx}`,
      label: `${s.name || s.key} (${s.key})`,
      description: `包含 ${s.fileCount ?? s.files?.length ?? 1} 个文件`,
    }));
    const rev = issueOneTimeChoiceRevision(skillChoiceKey, skillOpts, bot.version ?? null);
    pendingSkillChoice = {
      key: skillChoiceKey,
      revision: rev,
      targetId,
      resourceVersion: bot.version ?? null,
      items: skills.map((s) => ({ id: s.key })),
    };
    skillActions.push(
      {
        id: 'skill.inspect',
        label: '查看选定自定义技能的详情与文件清单',
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: {
          kind: 'choice',
          prompt: '请选择要查看详情的技能：',
          revision: rev,
          multiSelect: false,
          allowOther: false,
          options: skillOpts,
        },
      },
      {
        id: 'skill.download',
        label: '导出选定自定义技能包到本地 (.zip)',
        description: '默认安全导出到当前目录 <skillKey>.zip，不覆盖已有文件',
        category: 'capability',
        requiresUserDecision: true,
        inputSpec: {
          kind: 'choice',
          prompt: '请选择要导出为 .zip 的技能：',
          revision: rev,
          multiSelect: false,
          allowOther: false,
          options: skillOpts,
        },
      },
    );
  }
  skillActions.push({
    id: 'target.open',
    label: '返回主工作台',
    category: 'primary',
    requiresUserDecision: true,
    inputSpec: { kind: 'none' },
  });

  return finalizeTargetReceipt(ctx, {
    flowId,
    existingFlow: workingFlow,
    target: beforeTarget,
    mode,
    snapshot: live.snapshot,
    conversationId: live.conversationId,
    conversationMode: mode,
    includeSnapshotMessages: false,
    overrideState: 'COMPLETED',
    ...(pendingSkillChoice ? { pendingLocalChoice: pendingSkillChoice } : {}),
    extraMessages: [{ id: 'skill-list', source: 'system_notice', role: 'assistant', text: skillSummary }],
    summary: `当前共有 ${skills.length} 个自定义技能`,
    verification: { outcome: 'QUERY_RESULT', evidence: { skills } },
    overrideActions: skillActions,
  });
}
