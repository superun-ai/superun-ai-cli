/** 基于 Node 内建 readline 的智能体工厂零门槛交互式终端工作台（与 step 同源驱动）。 */
import { createInterface } from 'node:readline/promises';
import type { BotManagementApi } from '../api/bot-management-api.js';
import type { BotConversationMode, BotGatewayClient } from '../transport/bot-gateway-client.js';
import { OutputWriter } from '../output/writer.js';
import { CliError } from '../output/exit-codes.js';
import type {
  ActionChoiceOption,
  BotActionRequest,
  BotFlowReceipt,
  ExecutableBotAction,
} from './contracts.js';
import { createBotExecutionContext, dispatchBotStep } from './dispatcher.js';

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

/** 清理远端不受信任字段中的终端 ANSI 转义序列、控制字符与双向覆盖符，保留普通换行与制表符。 */
export function sanitizeTerminalDisplay(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(UNSAFE_CONTROL_RE, '');
}

function renderLobbyHeader(print: (line: string) => void) {
  print('');
  print('╭─ superun 智能体工厂 ─────────────────────────────────────────────────────────╮');
  print('│ 用对话培养单智能体或指挥官小队，挂载知识库、内置能力插件、云电脑与定时任务； │');
  print('│ 隔离试聊验收满意后，一键将单智能体或整支指挥官小队发布为公开或私有模板。     │');
  print('╰──────────────────────────────────────────────────────────────────────────────╯');
}

function renderDigestBanner(receipt: BotFlowReceipt, print: (line: string) => void) {
  const { target, digest } = receipt;
  if (!digest || target.kind === 'factory') return;

  const kindTag = target.kind === 'group' ? '指挥官小队' : '单智能体';
  const modeTag = target.mode === 'trial' ? '在对话中使用' : '设定调教';
  const phaseTag = digest.phase === 'ready' ? '核心设定已就绪 ✓' : '正在梳理工作职责';

  print('');
  print('────────────────────────────────────────────────────────────────────────────────');
  print(`[${kindTag} · ${target.name ?? target.id}] 模式：${modeTag} | 阶段：${phaseTag}`);

  const { profile, abilities, automationAndMemory, knowledge, distribution } = digest.slots;
  const instStatus = profile.hasInstructions ? `已保存(${profile.instructionsLength}字)` : '待设定';
  const enabledStr =
    abilities.enabledPlugins.length > 0
      ? `已开:${abilities.enabledPlugins.map((p) => p.label).join('/')}`
      : '未开';
  const availStr =
    abilities.availablePlugins.length > 0
      ? ` | 可开:${abilities.availablePlugins
          .map((p) => p.label)
          .slice(0, 3)
          .join('/')}`
      : '';
  const cloudStr = abilities.cloudComputer.enabled ? '已开启' : '关闭';
  const tplStr = distribution.linkedTemplate?.publishedRevision
    ? ` | 模板:第${distribution.linkedTemplate.publishedRevision}版`
    : '';

  print(
    `装备看板：职责[${instStatus}] | 内置插件[${enabledStr}${availStr}] | 知识库[${knowledge.boundLibraryIds.length}] | 定时任务[${automationAndMemory.routines.length}] | 云电脑[${cloudStr}]${tplStr}`,
  );
  if (target.kind === 'group' && profile.members && profile.members.length > 0) {
    print(
      `小队阵容（${profile.members.length} 名成员）：${profile.members.map((m) => `${m.name}${m.running ? '(运行中)' : ''}`).join('、')}`,
    );
  }
  if (digest.backgroundTaskRunning) {
    print('提示：有后台子任务正在并行处理，你可以随时继续输入。');
  }
  print('────────────────────────────────────────────────────────────────────────────────');
}

function renderReceiptBody(receipt: BotFlowReceipt, print: (line: string) => void) {
  if (receipt.target.kind === 'factory') {
    renderLobbyHeader(print);
  }

  // 写后配置核验反馈放在最显眼处
  const diff = receipt.verification?.configDiff;
  if (diff && (diff.changes.length > 0 || diff.warnings.length > 0)) {
    print('');
    if (diff.changes.length > 0) {
      print(
        `✓ 配置已自动保存（v${diff.previousVersion} -> v${diff.currentVersion}）：${diff.changes.join('；')}`,
      );
    }
    for (const warn of diff.warnings) {
      print(`! ${warn}`);
    }
  }

  renderDigestBanner(receipt, print);

  if (receipt.summary.trim()) {
    print('');
    print(`▸ ${receipt.summary}`);
  }

  for (const msg of receipt.messages) {
    print('');
    if (msg.role === 'memory_notice') {
      const undoHint = msg.memoryCard?.canUndo ? '（输入 /undo 可撤销）' : '';
      print(`[记忆更新] ${msg.text}${undoHint}`);
    } else if (msg.role === 'peer_notice') {
      print(`[小队协同] ${msg.text}`);
    } else if (msg.source === 'system_notice') {
      print(msg.text);
    } else {
      const prefix = msg.senderName ? `[${msg.senderName}]` : '[智能体]';
      print(`${prefix} ${msg.text}`);
    }
  }

  if (receipt.deliverables && receipt.deliverables.length > 0) {
    print('');
    print('云端生成产物：');
    for (const d of receipt.deliverables) {
      print(`  - ${d.name ?? d.fileId} (fileId: ${d.fileId}${d.mediaType ? `, ${d.mediaType}` : ''})`);
    }
  }

  if (receipt.error) {
    print('');
    print(`[提示] ${receipt.error.message}`);
  }
}

function parseNumberTokens(line: string, max: number, allowZero = false): number[] | undefined {
  const parts = line
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return undefined;
    const n = Number(p);
    if (n === 0 && allowZero) {
      nums.push(0);
      continue;
    }
    if (n < 1 || n > max) return undefined;
    nums.push(n);
  }
  return [...new Set(nums)];
}

function parseFileListInput(raw: string): string[] {
  return raw
    .split(/[,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function promptSingleChoiceSpec(
  rl: ReturnType<typeof createInterface>,
  print: (line: string) => void,
  spec: Extract<ExecutableBotAction['inputSpec'], { kind: 'choice' }>,
): Promise<{ selected?: string[]; text?: string; skip?: boolean } | 'CANCEL' | 'QUIT'> {
  print('');
  print(
    `${spec.prompt}${spec.multiSelect ? '（可多选，用逗号分隔编号如 1,2）' : ''}${spec.allowOther ? '（也可直接输入文字补充其他要求）' : ''}`,
  );
  spec.options.forEach((opt: ActionChoiceOption, idx: number) => {
    const rec = opt.recommended && !opt.label.includes('推荐') ? '（推荐）' : '';
    const desc = opt.description ? ` — ${opt.description}` : '';
    print(`  [${idx + 1}] ${opt.label}${rec}${desc}`);
  });
  if (spec.allowSkip) {
    print('  [0] 跳过此题');
  }

  for (;;) {
    const raw = (await rl.question('> ')).trim();
    if (!raw) continue;
    if (raw === '/quit' || (!spec.allowOther && (raw === 'q' || raw === 'exit'))) return 'QUIT';
    if (raw === '/cancel' || raw === '/back') return 'CANCEL';

    const nums = parseNumberTokens(raw, spec.options.length, Boolean(spec.allowSkip));
    if (nums) {
      if (nums.includes(0)) {
        return { skip: true };
      }
      if (!spec.multiSelect && nums.length > 1) {
        print('当前为单选题，请只输入 1 个编号。');
        continue;
      }
      return { selected: nums.map((n) => spec.options[n - 1]!.id) };
    }

    if (/^\d+(?:[,，\s]+\d+)*$/.test(raw)) {
      print(
        `编号超出有效范围，请输入 1-${spec.options.length}${spec.allowSkip ? ' 或 0 跳过' : ''}，或输入 /back 返回。`,
      );
      continue;
    }

    if (spec.allowOther) {
      return { text: raw };
    }
    print(
      `当前题目仅支持从预设选项中选择（1-${spec.options.length}${spec.allowSkip ? ' 或 0 跳过' : ''}），或输入 /back 返回。`,
    );
  }
}

async function promptMultiQuestionSpec(
  rl: ReturnType<typeof createInterface>,
  print: (line: string) => void,
  spec: Extract<ExecutableBotAction['inputSpec'], { kind: 'multiQuestion' }>,
): Promise<
  | {
      answers?: Array<{ questionIndex: number; selectedOptionIds?: string[]; otherText?: string }>;
      skip?: boolean;
    }
  | 'CANCEL'
  | 'QUIT'
> {
  const answers: Array<{ questionIndex: number; selectedOptionIds?: string[]; otherText?: string }> = [];
  for (let i = 0; i < spec.questions.length; i++) {
    const q = spec.questions[i]!;
    print('');
    print(
      `（第 ${i + 1}/${spec.questions.length} 题）${q.prompt}${q.multiSelect ? '（可多选，逗号分隔编号）' : ''}${q.allowOther ? '（或直接输入文字）' : ''}`,
    );
    q.options.forEach((opt, idx) => {
      print(`  [${idx + 1}] ${opt.label}`);
    });
    if (i === 0 && spec.allowSkip) {
      print('  [0] 跳过整组题目');
    }

    for (;;) {
      const raw = (await rl.question('> ')).trim();
      if (!raw) continue;
      if (raw === '/quit' || (!q.allowOther && (raw === 'q' || raw === 'exit'))) return 'QUIT';
      if (raw === '/cancel' || raw === '/back') return 'CANCEL';
      const nums = parseNumberTokens(raw, q.options.length, i === 0 && spec.allowSkip);
      if (nums) {
        if (nums.includes(0)) return { skip: true };
        if (!q.multiSelect && nums.length > 1) {
          print('本题为单选题，请只输入 1 个编号。');
          continue;
        }
        answers.push({
          questionIndex: q.questionIndex,
          selectedOptionIds: nums.map((n) => q.options[n - 1]!.id),
        });
        break;
      }
      if (/^\d+(?:[,，\s]+\d+)*$/.test(raw)) {
        print(`编号超出有效范围，请输入 1-${q.options.length} 之间的选项编号。`);
        continue;
      }
      if (q.allowOther) {
        answers.push({ questionIndex: q.questionIndex, otherText: raw });
        break;
      }
      print(`本题仅支持预设选项，请输入 1-${q.options.length} 之间的选项编号。`);
    }
  }
  return { answers };
}

export async function runTtyWorkbench(options: {
  endpoint: string;
  locale: string;
  initialTargetId?: string;
  initialMode?: BotConversationMode;
  management: BotManagementApi;
  gateway: BotGatewayClient;
  redact: (text: string) => string;
  outerSignal: AbortSignal;
}): Promise<void> {
  const print = (line: string) => {
    process.stdout.write(`${sanitizeTerminalDisplay(options.redact(line))}\n`);
  };
  const silentWriter = new OutputWriter(
    () => undefined,
    () => undefined,
  );
  silentWriter.redact = (value: string) => options.redact(value);

  let lastToolNotice = '';
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  let activeStepAbort: AbortController | undefined;
  let lastStepInterruptedByUser = false;
  let autoWaitedForTurn = false;
  let exitRequested = false;
  let currentFlowId: string | undefined;
  let currentTargetId = options.initialTargetId;
  let currentMode: BotConversationMode | undefined = options.initialMode;

  const onSigint = () => {
    if (activeStepAbort && !activeStepAbort.signal.aborted) {
      print('\n[已停止本地等待；远端任务若仍在执行，可稍后选择继续等待]');
      lastStepInterruptedByUser = true;
      activeStepAbort.abort();
      return;
    }
    exitRequested = true;
    rl.close();
  };
  rl.on('SIGINT', onSigint);

  const executeStep = async (
    req: BotActionRequest,
    allowStaleAutoRefresh = true,
  ): Promise<BotFlowReceipt | undefined> => {
    const stepController = new AbortController();
    activeStepAbort = stepController;
    lastStepInterruptedByUser = false;
    const combinedSignal = AbortSignal.any([options.outerSignal, stepController.signal]);
    lastToolNotice = '';
    try {
      const ctx = await createBotExecutionContext({
        endpoint: options.endpoint,
        locale: options.locale,
        management: options.management.withSignal(combinedSignal),
        gateway: options.gateway.withSignal(combinedSignal),
        output: silentWriter,
        signal: combinedSignal,
        onToolActivity: (activities) => {
          const textLine = activities.join(' · ');
          if (textLine && textLine !== lastToolNotice) {
            lastToolNotice = textLine;
            print(`  ... ${textLine}`);
          }
        },
      });
      return await dispatchBotStep(ctx, req);
    } catch (error) {
      if (stepController.signal.aborted && !options.outerSignal.aborted) {
        return undefined;
      }
      if (error instanceof CliError) {
        print(`\n[操作未完成] ${error.message}`);
        if (error.code === 'STALE_INTERACTION' && allowStaleAutoRefresh && currentTargetId) {
          return executeStep(
            {
              flowId: currentFlowId,
              action: 'target.open',
              targetId: currentTargetId,
              mode: currentMode,
            },
            false,
          );
        }
        return undefined;
      }
      throw error;
    } finally {
      activeStepAbort = undefined;
    }
  };

  try {
    print('正在连接 superun 智能体工厂...');
    let receipt = await executeStep(
      options.initialTargetId
        ? {
            action: 'target.open',
            targetId: options.initialTargetId,
            mode: options.initialMode,
          }
        : { action: 'factory.home' },
    );
    if (!receipt) return;

    while (!exitRequested && !options.outerSignal.aborted) {
      currentFlowId = receipt.flowId;
      if (receipt.target.id) currentTargetId = receipt.target.id;
      if (receipt.target.mode) currentMode = receipt.target.mode;

      renderReceiptBody(receipt, print);

      // 若打开的目标远端仍在运行且用户未主动 Ctrl+C 停止本地等待，自动无缝阻塞续等直至出结果/出题
      const primary = receipt.actions[0];
      if (
        receipt.state === 'RUNNING' &&
        primary?.id === 'turn.wait' &&
        !primary.requiresUserDecision &&
        !lastStepInterruptedByUser &&
        !autoWaitedForTurn
      ) {
        autoWaitedForTurn = true;
        print('\n远端智能体仍在执行中，正在自动续等回复（按 Ctrl+C 仅停止本地等待）...');
        const waited = await executeStep({
          flowId: currentFlowId,
          action: 'turn.wait',
          targetId: currentTargetId,
          mode: currentMode,
        });
        if (waited) {
          receipt = waited;
          continue;
        }
      }
      if (receipt.state !== 'RUNNING') {
        autoWaitedForTurn = false;
      }

      // 当处于 WAITING_INPUT 且首项动作就是直答选择题或文本题时，直接展示该题，省去多点一次菜单
      if (
        receipt.state === 'WAITING_INPUT' &&
        primary &&
        (primary.inputSpec.kind === 'choice' || primary.inputSpec.kind === 'multiQuestion')
      ) {
        if (primary.inputSpec.kind === 'choice') {
          const ans = await promptSingleChoiceSpec(rl, print, primary.inputSpec);
          if (ans === 'QUIT') break;
          if (ans === 'CANCEL') {
            receipt =
              (await executeStep(
                currentTargetId
                  ? {
                      flowId: currentFlowId,
                      action: 'target.open',
                      targetId: currentTargetId,
                      mode: currentMode,
                    }
                  : { flowId: currentFlowId, action: 'factory.home' },
              )) ?? receipt;
            continue;
          }
          print('\n正在提交并等待响应...');
          const next = await executeStep({
            flowId: currentFlowId,
            action: primary.id,
            input: {
              ...primary.presetInput,
              revision: primary.inputSpec.revision,
              ...ans,
            },
          });
          if (next) receipt = next;
          continue;
        }

        const multiAns = await promptMultiQuestionSpec(rl, print, primary.inputSpec);
        if (multiAns === 'QUIT') break;
        if (multiAns === 'CANCEL') {
          receipt =
            (await executeStep(
              currentTargetId
                ? {
                    flowId: currentFlowId,
                    action: 'target.open',
                    targetId: currentTargetId,
                    mode: currentMode,
                  }
                : { flowId: currentFlowId, action: 'factory.home' },
            )) ?? receipt;
          continue;
        }
        print('\n正在提交并等待响应...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: primary.id,
          input: {
            ...primary.presetInput,
            revision: primary.inputSpec.revision,
            ...multiAns,
          },
        });
        if (next) receipt = next;
        continue;
      }

      if (
        receipt.state === 'WAITING_INPUT' &&
        primary &&
        primary.inputSpec.kind === 'text' &&
        receipt.actions.length === 1
      ) {
        print(`\n${primary.inputSpec.prompt}（输入 /back 返回，q 退出）`);
        const raw = (await rl.question('> ')).trim();
        if (!raw && !primary.inputSpec.allowFiles) continue;
        if (raw === 'q' || raw === '/quit' || raw === 'exit') break;
        if (raw === '/back' || raw === '/lobby') {
          const next = await executeStep({ flowId: currentFlowId, action: 'factory.home' });
          if (next) receipt = next;
          continue;
        }
        let attachedFiles: string[] = [];
        if (primary.inputSpec.allowFiles) {
          print('如需附带本地文件，请输入文件路径（多个文件用逗号分隔，直接回车跳过）：');
          const fileLine = (await rl.question('附件> ')).trim();
          if (fileLine) attachedFiles = parseFileListInput(fileLine);
        }
        if (!raw && attachedFiles.length === 0) continue;
        print('\n正在处理...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: primary.id,
          input: {
            ...primary.presetInput,
            ...(raw ? { text: raw } : {}),
            ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
          },
        });
        if (next) receipt = next;
        continue;
      }

      // 常规动作菜单（包括 WAITING_AUTH OAuth 引导与 COMPLETED 渐进式菜单）
      const oauthAction = receipt.actions.find((a) => a.inputSpec.kind === 'oauth');
      if (
        receipt.state === 'WAITING_AUTH' &&
        oauthAction &&
        oauthAction.inputSpec.kind === 'oauth' &&
        oauthAction.inputSpec.authorizationUrl
      ) {
        print(`\n请先在浏览器打开以下授权地址完成「${oauthAction.inputSpec.connectorKey}」授权：`);
        print(`  ${oauthAction.inputSpec.authorizationUrl}`);
      }

      print('');
      const hasChatTarget = receipt.target.kind === 'bot' || receipt.target.kind === 'group';
      const shortcutHint =
        receipt.target.mode === 'trial'
          ? '/reset 开启新对话，/attach <路径> 附带文件，/lobby 回大厅，q 退出'
          : `${receipt.target.kind === 'group' ? '/members 管成员，' : ''}/cap 配置能力，/attach <路径> 附带文件，/lobby 回大厅，q 退出`;
      const promptTitle = receipt.guidance?.heading
        ? hasChatTarget
          ? `${receipt.guidance.heading}（输入编号选择，或直接打字对话；${shortcutHint}）`
          : `${receipt.guidance.heading}（输入编号，q 退出）`
        : hasChatTarget
          ? `接下来你想做什么？（输入编号选择，或直接打字对话；${shortcutHint}）`
          : '请选择操作（输入编号，q 退出）：';
      print(promptTitle);
      receipt.actions.forEach((act, idx) => {
        const desc = act.description ? ` — ${act.description}` : '';
        print(`  [${idx + 1}] ${act.label}${desc}`);
      });

      const rawLine = (await rl.question('> ')).trim();
      if (!rawLine) continue;
      if (rawLine === 'q' || rawLine === '/quit' || rawLine === 'exit') break;
      if (rawLine === '/lobby' || rawLine === '/home') {
        currentTargetId = undefined;
        currentMode = undefined;
        const next = await executeStep({ flowId: currentFlowId, action: 'factory.home' });
        if (next) receipt = next;
        continue;
      }
      if (hasChatTarget && (rawLine === '/cap' || rawLine === '/menu')) {
        print('\n正在打开能力与资料面板...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: 'capability.menu',
          targetId: currentTargetId,
          mode: currentMode,
        });
        if (next) receipt = next;
        continue;
      }
      if (hasChatTarget && rawLine === '/members' && receipt.target.kind === 'group') {
        print('\n正在加载小队成员管理面板...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: 'group.members',
          targetId: currentTargetId,
          mode: currentMode,
        });
        if (next) receipt = next;
        continue;
      }
      if (hasChatTarget && rawLine === '/reset' && receipt.target.mode === 'trial') {
        print('\n正在开启全新对话...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: 'trial.reset',
          targetId: currentTargetId,
          mode: 'trial',
        });
        if (next) receipt = next;
        continue;
      }
      if (hasChatTarget && rawLine === '/undo') {
        const undoable = [...receipt.messages].reverse().find((m) => m.memoryCard?.canUndo)?.memoryCard;
        if (!undoable) {
          print('当前本轮没有可撤销的共享偏好记忆卡片。');
          continue;
        }
        print('\n正在撤销刚写入的共享偏好记忆...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: 'memory.undo',
          targetId: currentTargetId,
          mode: 'setup',
          input: { params: { cardId: undoable.cardId } },
        });
        if (next) receipt = next;
        continue;
      }

      // 纯数字输入仅作为菜单编号解析，越界时提示有效范围而非误当聊天文本发送
      if (/^\d+$/.test(rawLine)) {
        const menuIndex = Number(rawLine) - 1;
        if (menuIndex < 0 || menuIndex >= receipt.actions.length) {
          print(
            `编号 "${rawLine}" 超出菜单范围，请输入 1-${receipt.actions.length} 之间的有效编号${hasChatTarget ? `（如需直接向智能体发送纯数字内容，请输入 "/say ${rawLine}"）` : ''}。`,
          );
          continue;
        }
        const chosen = receipt.actions[menuIndex]!;
        if (chosen.inputSpec.kind === 'choice') {
          const ans = await promptSingleChoiceSpec(rl, print, chosen.inputSpec);
          if (ans === 'QUIT') break;
          if (ans === 'CANCEL') continue;
          print('\n正在执行...');
          const next = await executeStep({
            flowId: currentFlowId,
            action: chosen.id,
            input: {
              ...chosen.presetInput,
              revision: chosen.inputSpec.revision,
              ...ans,
            },
          });
          if (next) receipt = next;
          continue;
        }
        if (chosen.inputSpec.kind === 'text') {
          print(
            `\n${chosen.inputSpec.prompt}（${chosen.inputSpec.allowFiles ? '可先输入文字或直接回车只发附件；输入 /cancel 取消' : '直接回车取消'}）`,
          );
          const textVal = (await rl.question('> ')).trim();
          if (textVal === '/cancel' || textVal === '/back') continue;
          let attachedFiles: string[] = [];
          if (chosen.inputSpec.allowFiles) {
            print('如需附带本地文件，请输入文件路径（多个文件用逗号分隔，直接回车不附带附件）：');
            const fileLine = (await rl.question('附件> ')).trim();
            if (fileLine === '/cancel' || fileLine === '/back') continue;
            if (fileLine) attachedFiles = parseFileListInput(fileLine);
          }
          if (!textVal && attachedFiles.length === 0) continue;
          const prefix = chosen.presetInput?.text ? `${chosen.presetInput.text} ` : '';
          const finalText = textVal
            ? chosen.id === 'setup.send' && prefix && !textVal.startsWith(prefix.trim())
              ? `${prefix}${textVal}`
              : textVal
            : (chosen.presetInput?.text ?? '');
          print('\n正在执行并等待回复...');
          const next = await executeStep({
            flowId: currentFlowId,
            action: chosen.id,
            input: {
              ...chosen.presetInput,
              ...(finalText ? { text: finalText } : {}),
              ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
            },
          });
          if (next) receipt = next;
          continue;
        }

        print('\n正在执行...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: chosen.id,
          input: chosen.presetInput,
        });
        if (next) receipt = next;
        continue;
      }

      // 在已打开的智能体或小队工作台中支持 /attach 附带文件或 /say 显式发送消息
      if (hasChatTarget) {
        const sendAction = receipt.target.mode === 'trial' ? 'trial.send' : 'setup.send';
        if (rawLine.startsWith('/attach ')) {
          const rest = rawLine.slice('/attach '.length).trim();
          const files = parseFileListInput(rest);
          if (files.length === 0) {
            print('请在 /attach 后提供至少一个本地文件路径。');
            continue;
          }
          print('请输入伴随附件发送的消息说明（直接回车仅发送附件）：');
          const msgText = (await rl.question('消息> ')).trim();
          print('\n正在上传附件并发送消息...');
          const next = await executeStep({
            flowId: currentFlowId,
            action: sendAction,
            input: {
              ...(msgText ? { text: msgText } : {}),
              files,
            },
          });
          if (next) receipt = next;
          continue;
        }

        const chatText = rawLine.startsWith('/say ') ? rawLine.slice('/say '.length).trim() : rawLine;
        if (!chatText) continue;
        print('\n正在发送消息并等待回复...');
        const next = await executeStep({
          flowId: currentFlowId,
          action: sendAction,
          input: { text: chatText },
        });
        if (next) receipt = next;
        continue;
      }

      print(`请输入 1-${receipt.actions.length} 之间的操作编号，或输入 q 退出。`);
    }
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      !exitRequested &&
      !(error instanceof Error && error.name === 'AbortError') &&
      errCode !== 'ERR_USE_AFTER_CLOSE'
    ) {
      throw error;
    }
  } finally {
    rl.off('SIGINT', onSigint);
    rl.close();
    const resumeHint = currentTargetId ? ` superun-ai factory ${currentTargetId}` : ' superun-ai factory';
    print(`\n已退出智能体工厂终端；随时可运行${resumeHint} 继续。`);
  }
}
