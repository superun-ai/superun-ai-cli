/** 本次命令的连接配置。@author xiuyu.yi */
import { BOT_GATEWAY_ORIGIN, DEFAULT_ENDPOINT, MAIN_HOST } from './constants.js';
import { CliError } from '../output/exit-codes.js';

export type RuntimeConfig = {
  endpoint: string;
  locale: string;
  timeoutMs: number;
};

/** 仅用于作品的托管地址，兼容已分发的预览脚本。 */
export function getSuperunHostingDomain(endpoint: string): string {
  const hostname = new URL(endpoint).hostname;
  const china = [MAIN_HOST, 'suxiaoqiang.com'].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
  return china ? 'superun.yun' : 'superun.app';
}

/** 按发布目标区域选择正式托管域名，未明确时回退当前站点域。 */
export function getHostingDomainByRegion(endpoint: string, targetRegion?: string | null): string {
  if (targetRegion === 'CN') return 'superun.yun';
  if (targetRegion === 'INTL') return 'superun.app';
  return getSuperunHostingDomain(endpoint);
}

/** 与 Glow 项目路由一致，按当前连接环境生成项目工作台地址。 */
export function buildProjectUrl(endpoint: string, sessionId: string): string {
  return new URL(`/web/project/${encodeURIComponent(sessionId)}`, endpoint).href;
}

// 旧观察器和历史回执会显式传主站地址。拒绝其他目标，避免把测试操作误发到线上。
function checkLegacyAddress(name: string, value: string | undefined, expected: string): void {
  if (value !== undefined && value !== expected && value !== expected + '/') {
    throw new CliError('INVALID_ARGUMENT', `仅支持正式服务，请移除 ${name} 或使用 ${expected}。`);
  }
}

export function runtimeConfig(options: { endpoint?: string; locale?: string }): RuntimeConfig {
  checkLegacyAddress('--endpoint', options.endpoint, DEFAULT_ENDPOINT);
  checkLegacyAddress('SUPERUN_ENDPOINT', process.env.SUPERUN_ENDPOINT, DEFAULT_ENDPOINT);
  checkLegacyAddress('SUPERUN_BOT_GATEWAY_URL', process.env.SUPERUN_BOT_GATEWAY_URL, BOT_GATEWAY_ORIGIN);
  return {
    endpoint: DEFAULT_ENDPOINT,
    locale: options.locale ?? 'zh-CN',
    timeoutMs: 65_000,
  };
}
