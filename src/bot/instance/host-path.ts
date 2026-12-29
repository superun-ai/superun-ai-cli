/** 根据智能体工厂准备脚本真实路径唯一定位当前宿主的个人技能目录（WorkBuddy / Qoder / 豆包工作伙伴）。 */
import { constants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { stateDirectory } from '../../config/state-directory.js';
import { fingerprint } from '../../interactions/draft-store.js';

export type InstanceHostKind = 'workbuddy' | 'qoder' | 'doubao';

export type ResolvedInstanceHost =
  | {
      kind: 'directory';
      host: InstanceHostKind;
      hostKey: string;
      skillsDir: string;
      backupBaseDir: string;
    }
  | {
      kind: 'export_zip';
      host: 'doubao';
      hostKey: string;
      exportDir: string;
    };

const MAX_ENTRY_SCRIPT_BYTES = 256 * 1024;
const QODER_ROOT_NAMES = new Set(['.qoder', '.qoder-cn', '.qoderwork']);
const WORKBUDDY_ROOT_NAMES = new Set(['.workbuddy']);
const DOUBAO_USER_SKILLS_DIR_NAME = '.user_skills';
const BACKUP_SEGMENT_NAMES = new Set(['backups', '.backups', '.skill-backups', '.squad-kit']);

export function isDoubaoWorkplaceEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LARKSUITE_CLI_AGENT_NAME === 'aily_agent' || env.DOUBAO_OFFICE_AGENT_NAME === 'doubao_moa';
}

function isInsideDir(childPath: string, parentPath: string): boolean {
  const normalizedParent = parentPath.endsWith(sep) ? parentPath : parentPath + sep;
  return childPath.startsWith(normalizedParent);
}

function hasBackupSegment(filePath: string): boolean {
  return filePath.split(sep).some((part) => BACKUP_SEGMENT_NAMES.has(part));
}

function isReadonlySystemOrEphemeralSkillPath(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, '/');
  return (
    normalized.startsWith('/Applications/') ||
    normalized.startsWith('/usr/') ||
    normalized.startsWith('/opt/') ||
    normalized.includes('/.aily-cli/runtimes/') ||
    normalized.includes('/.aily-cli/current/') ||
    normalized.includes('/.aily-cli/session/')
  );
}

function backupDirFor(host: InstanceHostKind, rootId: string): string {
  return join(
    stateDirectory('factory'),
    'instance-backups',
    `${host}-${fingerprint([host, rootId]).slice(0, 16)}`,
  );
}

/** 校验传入脚本必须是智能体工厂专属 prepare-cli.mjs 的真实落盘文件（拒绝其他专家包、软链欺骗、备份目录或临时目录）。 */
async function verifyFactoryPrepareScriptFile(candidatePath: string): Promise<string | undefined> {
  const trimmed = candidatePath.trim();
  if (!trimmed) return undefined;
  let realEntry: string;
  try {
    realEntry = await realpath(trimmed);
    const info = await lstat(realEntry);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_ENTRY_SCRIPT_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (basename(realEntry) !== 'prepare-cli.mjs') return undefined;
  if (hasBackupSegment(realEntry)) return undefined;

  const realTmp = await realpath(tmpdir()).catch(() => resolve(tmpdir()));
  if (isInsideDir(realEntry, realTmp) || isInsideDir(realEntry, resolve(tmpdir()))) {
    return undefined;
  }

  try {
    const content = await readFile(realEntry, 'utf8');
    if (
      !content.includes('export async function prepare(') ||
      !content.includes('factory-instance-skill-v1') ||
      !content.includes('superun-agent-factory')
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return realEntry;
}

function findAncestorWithChild(
  filePath: string,
  matchParentName: (name: string) => boolean,
  requiredChildName: string,
): string | undefined {
  let current = dirname(filePath);
  while (true) {
    const parent = dirname(current);
    if (parent === current) return undefined;
    if (basename(current) === requiredChildName && matchParentName(basename(parent))) {
      return parent;
    }
    current = parent;
  }
}

function findNamedAncestor(filePath: string, targetName: string): string | undefined {
  let current = dirname(filePath);
  while (true) {
    if (basename(current) === targetName) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function hasDoubaoFactoryLabelHeader(skillDir: string): Promise<boolean> {
  try {
    const raw = await readFile(join(skillDir, 'SKILL.md'), 'utf8');
    const fmMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw.slice(0, 4096));
    if (!fmMatch?.[1]) return false;
    const header = fmMatch[1];
    return /^name:\s*["']?superun-agent-factory["']?\s*$/m.test(header) && /^label:\s*\S+/m.test(header);
  } catch {
    return false;
  }
}

async function isSafeExistingOrCreatableRoot(rootDir: string): Promise<string | undefined> {
  try {
    const info = await lstat(rootDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
    return await realpath(rootDir);
  } catch {
    return undefined;
  }
}

async function isSafeSkillsParentDirectory(skillsDir: string, expectedParentReal: string): Promise<boolean> {
  try {
    const info = await lstat(skillsDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const realSkills = await realpath(skillsDir);
    if (!isInsideDir(realSkills, expectedParentReal)) return false;
    await access(realSkills, constants.W_OK);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await access(expectedParentReal, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * 校验并解析 `--host-entry <prepare-cli.mjs>` 对应的宿主安装目标。
 * 未传、签名不符或无法安全确认归属时一律返回 undefined，绝不猜测或跨客户端写入。
 */
export async function resolveInstanceHost(
  hostEntry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedInstanceHost | undefined> {
  if (!hostEntry?.trim()) return undefined;

  const realEntry = await verifyFactoryPrepareScriptFile(hostEntry);
  if (!realEntry) {
    return undefined;
  }

  const factoryDir = findNamedAncestor(realEntry, 'superun-agent-factory');
  if (!factoryDir) {
    return undefined;
  }

  // 1. Qoder / Qoder CN / QoderWork：从真实插件路径定位对应配置根（互不串写）
  const qoderCandidate = findAncestorWithChild(realEntry, (name) => QODER_ROOT_NAMES.has(name), 'plugins');
  if (qoderCandidate) {
    const qoderRoot = await isSafeExistingOrCreatableRoot(qoderCandidate);
    if (!qoderRoot) return undefined;
    const skillsDir = join(qoderRoot, 'skills');
    if (!(await isSafeSkillsParentDirectory(skillsDir, qoderRoot))) return undefined;
    return {
      kind: 'directory',
      host: 'qoder',
      hostKey: `qoder:${qoderRoot}`,
      skillsDir,
      backupBaseDir: backupDirFor('qoder', qoderRoot),
    };
  }

  // 2. WorkBuddy：优先核对 WORKBUDDY_CONFIG_DIR，否则匹配 .workbuddy/plugins/...
  const rawWbConfig = env.WORKBUDDY_CONFIG_DIR?.trim();
  if (rawWbConfig) {
    const wbConfigReal = await isSafeExistingOrCreatableRoot(rawWbConfig);
    if (wbConfigReal && isInsideDir(realEntry, join(wbConfigReal, 'plugins'))) {
      const skillsDir = join(wbConfigReal, 'skills');
      if (!(await isSafeSkillsParentDirectory(skillsDir, wbConfigReal))) return undefined;
      return {
        kind: 'directory',
        host: 'workbuddy',
        hostKey: `workbuddy:${wbConfigReal}`,
        skillsDir,
        backupBaseDir: backupDirFor('workbuddy', wbConfigReal),
      };
    }
  }
  const wbCandidate = findAncestorWithChild(realEntry, (name) => WORKBUDDY_ROOT_NAMES.has(name), 'plugins');
  if (wbCandidate) {
    const wbRoot = await isSafeExistingOrCreatableRoot(wbCandidate);
    if (!wbRoot) return undefined;
    const skillsDir = join(wbRoot, 'skills');
    if (!(await isSafeSkillsParentDirectory(skillsDir, wbRoot))) return undefined;
    return {
      kind: 'directory',
      host: 'workbuddy',
      hostKey: `workbuddy:${wbRoot}`,
      skillsDir,
      backupBaseDir: backupDirFor('workbuddy', wbRoot),
    };
  }

  // 3. 豆包工作伙伴：仅认可已确认的 .user_skills 持久个人技能目录，纯云端会话容器降级为标准 ZIP 导出
  const isDoubaoEnv = isDoubaoWorkplaceEnv(env);
  const isDoubaoBundle = isDoubaoEnv || (await hasDoubaoFactoryLabelHeader(factoryDir));
  if (isDoubaoBundle) {
    const parentDir = dirname(factoryDir);
    if (
      basename(parentDir) === DOUBAO_USER_SKILLS_DIR_NAME &&
      !isReadonlySystemOrEphemeralSkillPath(parentDir)
    ) {
      const realUserSkills = await isSafeExistingOrCreatableRoot(parentDir);
      if (realUserSkills) {
        try {
          await access(realUserSkills, constants.W_OK);
          return {
            kind: 'directory',
            host: 'doubao',
            hostKey: `doubao:${realUserSkills}`,
            skillsDir: realUserSkills,
            backupBaseDir: backupDirFor('doubao', realUserSkills),
          };
        } catch {
          // 只读挂载时继续判断是否属于豆包工作伙伴云端环境导出
        }
      }
    }
    if (isDoubaoEnv) {
      const exportDir = await realpath(process.cwd()).catch(() => resolve(process.cwd()));
      return {
        kind: 'export_zip',
        host: 'doubao',
        hostKey: `doubao:export:${exportDir}`,
        exportDir,
      };
    }
  }

  return undefined;
}
