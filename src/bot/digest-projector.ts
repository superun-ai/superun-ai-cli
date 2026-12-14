/** 从 BotDTO / GroupDTO 投影实时 5 大装备看板（WorkbenchDigest）并计算写前写后配置差异。 */
import type { BotRoutineSummary, LinkedTemplateSummary } from '../api/bot-management-api.js';
import type { BotConfigDiff, WorkbenchDigest } from './contracts.js';
import type { LoadedFactoryTarget } from './target-adapter.js';
import { extractBoundLibraryIds } from './setup-protocol.js';

const BUILTIN_PLUGIN_LABELS: Record<string, string> = {
  image: '图片生成',
  video: '视频生成',
  tts: '语音合成',
  ocr: '图片文字识别',
  asr: '录音转文字',
};

export function pluginDisplayLabel(key: string): string {
  return BUILTIN_PLUGIN_LABELS[key] ? `${BUILTIN_PLUGIN_LABELS[key]} (${key})` : key;
}

export function isSystemInternalRoutine(routine: BotRoutineSummary): boolean {
  return routine.key === 'bot-connector' || routine.triggerType === 'WEBHOOK';
}

export function formatRoutineScheduleSummary(routine: BotRoutineSummary): string {
  if (routine.triggerType === 'WEBHOOK') return '外部事件触发 (Webhook)';
  const cron = routine.cronExpression?.trim() ?? '';
  const tz = routine.timeZone?.trim() || 'Asia/Shanghai';
  const parts = cron.split(/\s+/);
  if (parts.length === 5) {
    const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === '*' && mon === '*') {
      const hh = hour.padStart(2, '0');
      const mm = min.padStart(2, '0');
      if (dow === '*') return `每天 ${hh}:${mm} (${tz})`;
      const weekMap: Record<string, string> = {
        '0': '周日',
        '7': '周日',
        '1': '周一',
        '2': '周二',
        '3': '周三',
        '4': '周四',
        '5': '周五',
        '6': '周六',
      };
      const days = dow.split(',').map((d) => weekMap[d] ?? d);
      return `每${days.join('、')} ${hh}:${mm} (${tz})`;
    }
  }
  return cron ? `${cron} (${tz})` : `未配置周期 (${tz})`;
}

export function projectWorkbenchDigest(
  target: LoadedFactoryTarget,
  options: {
    backgroundTaskRunning?: boolean;
    activeMembers?: Array<{ botId: string; name: string; status: string }>;
    linkedTemplate?: LinkedTemplateSummary;
  } = {},
): WorkbenchDigest {
  const bot = target.effectiveBot;
  const config = bot.config;
  const description =
    target.kind === 'group'
      ? target.group.description?.trim() || config?.description?.trim() || ''
      : config?.description?.trim() || bot.description?.trim() || '';
  const instructions =
    target.kind === 'group'
      ? target.group.instructions?.trim() || config?.instructions?.trim() || ''
      : config?.instructions?.trim() || '';

  const hasDescription = description.length > 0;
  const hasInstructions = instructions.length > 0;
  const phase: 'shaping' | 'ready' = hasInstructions ? 'ready' : 'shaping';
  const phaseLabel =
    phase === 'ready'
      ? '核心设定已就绪（可试聊验收、挂装备或发布模板）'
      : target.kind === 'group'
        ? '正在梳理小队目标与成员分工'
        : '正在梳理智能体工作职责';

  const enabledKeys = new Set((config?.pluginMcps ?? []).filter(Boolean));
  const candidateKeys = Array.isArray(bot.availablePluginMcps) ? bot.availablePluginMcps : [];
  const allKnownKeys = [...new Set([...enabledKeys, ...candidateKeys])];

  const enabledPlugins = [...enabledKeys].map((key) => ({
    key,
    label: BUILTIN_PLUGIN_LABELS[key] ?? key,
  }));
  const availablePlugins = allKnownKeys
    .filter((key) => !enabledKeys.has(key))
    .map((key) => ({
      key,
      label: BUILTIN_PLUGIN_LABELS[key] ?? key,
    }));

  const customSkills = (config?.skills ?? []).map((s) => ({
    key: s.key,
    name: s.name || s.key,
    enabled: s.enabled !== false,
    fileCount: s.fileCount ?? s.files?.length ?? 1,
  }));

  const visibleRoutines = (config?.routines ?? [])
    .filter((r) => !isSystemInternalRoutine(r))
    .map((r) => ({
      key: r.key || r.routineId || 'routine',
      ...(r.routineId ? { routineId: r.routineId } : {}),
      name: r.name || r.key || '例行任务',
      enabled: r.enabled !== false,
      triggerType: r.triggerType || 'SCHEDULE',
      scheduleSummary: formatRoutineScheduleSummary(r),
    }));

  const boundLibraryIds = extractBoundLibraryIds(config);
  const runningMap = new Map((options.activeMembers ?? []).map((m) => [m.botId, m.status]));

  return {
    phase,
    phaseLabel,
    backgroundTaskRunning: Boolean(options.backgroundTaskRunning),
    ...(options.activeMembers && options.activeMembers.length > 0
      ? { activeMembers: options.activeMembers }
      : {}),
    slots: {
      profile: {
        ...(hasDescription ? { description } : {}),
        hasDescription,
        hasInstructions,
        instructionsLength: instructions.length,
        ...(config?.modelId || config?.model ? { modelId: config?.modelId ?? config?.model } : {}),
        availableModels: bot.availableModels ?? [],
        ...(target.kind === 'group'
          ? {
              members: target.members.map((m) => ({
                ...m,
                running: runningMap.get(m.botId) === 'running' || runningMap.get(m.botId) === 'rescheduling',
              })),
            }
          : {}),
      },
      abilities: {
        enabledPlugins,
        availablePlugins,
        customSkills,
        cloudComputer: { enabled: Boolean(config?.cloudComputer?.enabled) },
      },
      automationAndMemory: {
        routines: visibleRoutines,
        sharedMemoryEnabled: config?.memory?.enabled !== false,
        personalMemoryEnabled: config?.memory?.personalEnabled !== false,
      },
      knowledge: {
        boundLibraryIds,
      },
      distribution: {
        ...(options.linkedTemplate
          ? {
              linkedTemplate: {
                templateId: options.linkedTemplate.templateId,
                ...(options.linkedTemplate.templateKind
                  ? { templateKind: options.linkedTemplate.templateKind }
                  : {}),
                ...(options.linkedTemplate.publishedRevision !== undefined
                  ? { publishedRevision: options.linkedTemplate.publishedRevision }
                  : {}),
                ...(options.linkedTemplate.openToOthers !== undefined
                  ? { openToOthers: options.linkedTemplate.openToOthers }
                  : {}),
              },
            }
          : {}),
      },
    },
  };
}

/** 对比写操作或 setup 对话前后的配置快照，明确输出实际生效项与意外丢失警告。 */
export function computeBotConfigDiff(
  before: LoadedFactoryTarget,
  after: LoadedFactoryTarget,
): BotConfigDiff | undefined {
  const prevBot = before.effectiveBot;
  const nextBot = after.effectiveBot;
  const prevVersion =
    before.kind === 'group' ? (before.group.version ?? prevBot.version ?? 1) : (prevBot.version ?? 1);
  const nextVersion =
    after.kind === 'group' ? (after.group.version ?? nextBot.version ?? 1) : (nextBot.version ?? 1);

  const changes: string[] = [];
  const warnings: string[] = [];

  if (before.name !== after.name) {
    changes.push(`名称：${before.name} -> ${after.name}`);
  }

  const prevDesc =
    before.kind === 'group'
      ? before.group.description?.trim() || prevBot.config?.description?.trim() || ''
      : prevBot.config?.description?.trim() || prevBot.description?.trim() || '';
  const nextDesc =
    after.kind === 'group'
      ? after.group.description?.trim() || nextBot.config?.description?.trim() || ''
      : nextBot.config?.description?.trim() || nextBot.description?.trim() || '';
  if (prevDesc !== nextDesc) {
    changes.push(
      prevDesc
        ? '工作简介：已更新'
        : `工作简介：未设置 -> 已保存（${nextDesc.slice(0, 40)}${nextDesc.length > 40 ? '...' : ''}）`,
    );
  }

  const prevInst =
    before.kind === 'group'
      ? before.group.instructions?.trim() || prevBot.config?.instructions?.trim() || ''
      : prevBot.config?.instructions?.trim() || '';
  const nextInst =
    after.kind === 'group'
      ? after.group.instructions?.trim() || nextBot.config?.instructions?.trim() || ''
      : nextBot.config?.instructions?.trim() || '';
  if (prevInst !== nextInst) {
    if (!prevInst && nextInst) {
      changes.push(`工作职责指令：未设置 -> 已保存（${nextInst.length} 字）`);
    } else if (prevInst && !nextInst) {
      warnings.push('警告：原有的工作职责指令在本轮操作后被清空，请核对是否符合预期');
    } else {
      changes.push(`工作职责指令：已更新（${prevInst.length} 字 -> ${nextInst.length} 字）`);
    }
  }

  const prevModel = prevBot.config?.modelId ?? prevBot.config?.model;
  const nextModel = nextBot.config?.modelId ?? nextBot.config?.model;
  if (prevModel !== nextModel && nextModel) {
    changes.push(`底层模型：${prevModel ?? '默认'} -> ${nextModel}`);
  }

  const prevPlugins = new Set(prevBot.config?.pluginMcps ?? []);
  const nextPlugins = new Set(nextBot.config?.pluginMcps ?? []);
  const addedPlugins = [...nextPlugins].filter((k) => !prevPlugins.has(k));
  const removedPlugins = [...prevPlugins].filter((k) => !nextPlugins.has(k));
  if (addedPlugins.length > 0) {
    changes.push(`开启内置技能：${addedPlugins.map(pluginDisplayLabel).join('、')}`);
  }
  if (removedPlugins.length > 0) {
    changes.push(`关闭内置技能：${removedPlugins.map(pluginDisplayLabel).join('、')}`);
  }

  const prevCloud = Boolean(prevBot.config?.cloudComputer?.enabled);
  const nextCloud = Boolean(nextBot.config?.cloudComputer?.enabled);
  if (prevCloud !== nextCloud) {
    changes.push(`云电脑：${nextCloud ? '已开启' : '已关闭'}`);
  }

  // 自定义技能比对
  const prevSkills = new Map((prevBot.config?.skills ?? []).map((s) => [s.key, s]));
  const nextSkills = new Map((nextBot.config?.skills ?? []).map((s) => [s.key, s]));
  for (const [key, s] of nextSkills) {
    const old = prevSkills.get(key);
    if (!old) {
      changes.push(`新增自定义技能：「${s.name || key}」`);
    } else if (
      old.contentSha256 !== s.contentSha256 ||
      old.version !== s.version ||
      old.enabled !== s.enabled
    ) {
      changes.push(`更新自定义技能：「${s.name || key}」`);
    }
  }
  for (const [key, old] of prevSkills) {
    if (!nextSkills.has(key)) {
      warnings.push(`注意：原有自定义技能「${old.name || key}」已被移除，请核对是否符合预期`);
    }
  }

  // 例行任务比对（严密监控旧任务意外丢失）
  const prevRoutines = new Map(
    (prevBot.config?.routines ?? []).map((r) => [r.key || r.routineId || r.name || '', r]),
  );
  const nextRoutines = new Map(
    (nextBot.config?.routines ?? []).map((r) => [r.key || r.routineId || r.name || '', r]),
  );
  for (const [key, r] of nextRoutines) {
    if (!key || isSystemInternalRoutine(r)) continue;
    const old = prevRoutines.get(key);
    if (!old) {
      changes.push(`新增定时任务：「${r.name || key}」（${formatRoutineScheduleSummary(r)}）`);
    } else if (
      old.cronExpression !== r.cronExpression ||
      old.instructions !== r.instructions ||
      old.enabled !== r.enabled ||
      old.name !== r.name
    ) {
      changes.push(
        `更新定时任务：「${r.name || key}」（${r.enabled === false ? '已暂停' : formatRoutineScheduleSummary(r)}）`,
      );
    }
  }
  for (const [key, old] of prevRoutines) {
    if (!key) continue;
    if (!nextRoutines.has(key)) {
      if (isSystemInternalRoutine(old)) {
        warnings.push(`警告：系统内置触发器「${key}」在更新后缺失，可能影响连接器授权自动续跑`);
      } else {
        warnings.push(`警告：原有定时任务「${old.name || key}」在本次更新后被移除，请核对是否被意外覆盖`);
      }
    }
  }

  // 知识库比对
  const prevLibs = new Set(extractBoundLibraryIds(prevBot.config));
  const nextLibs = new Set(extractBoundLibraryIds(nextBot.config));
  const addedLibs = [...nextLibs].filter((id) => !prevLibs.has(id));
  const removedLibs = [...prevLibs].filter((id) => !nextLibs.has(id));
  if (addedLibs.length > 0) changes.push(`绑定知识库：${addedLibs.join('、')}`);
  if (removedLibs.length > 0) changes.push(`解绑知识库：${removedLibs.join('、')}`);

  // 小队成员比对
  if (before.kind === 'group' && after.kind === 'group') {
    const prevMembers = new Set(before.group.memberBotIds ?? []);
    const nextMembers = new Set(after.group.memberBotIds ?? []);
    const addedM = [...nextMembers].filter((id) => !prevMembers.has(id));
    const removedM = [...prevMembers].filter((id) => !nextMembers.has(id));
    if (addedM.length > 0) {
      changes.push(`小队新增成员：${addedM.map((id) => after.memberNames.get(id) ?? id).join('、')}`);
    }
    if (removedM.length > 0) {
      changes.push(`小队移出成员：${removedM.map((id) => before.memberNames.get(id) ?? id).join('、')}`);
    }
  }

  if (prevVersion === nextVersion && changes.length === 0 && warnings.length === 0) {
    return undefined;
  }

  return {
    previousVersion: prevVersion,
    currentVersion: nextVersion,
    changes,
    warnings,
  };
}
