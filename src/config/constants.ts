/** CLI 固定配置与包元数据。@author xiuyu.yi */
import { createRequire } from 'node:module';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const metadata = z
  .object({
    name: z.string(),
    version: z.string(),
    private: z.boolean().optional(),
    publishConfig: z.object({ registry: z.string().url() }),
  })
  .parse(require('../../package.json'));

export const PACKAGE_NAME = metadata.name;
export const PACKAGE_VERSION = metadata.version;
export const PACKAGE_PRIVATE = metadata.private === true;
export const NPM_REGISTRY = metadata.publishConfig.registry;
export const COMMAND_NAME = 'superun-ai';
export const SCHEMA_VERSION = '1';
export const MAIN_HOST = 'superun.com';
export const DEFAULT_ENDPOINT = `https://${MAIN_HOST}`;
export const BOT_GATEWAY_ORIGIN = `https://gateway.${MAIN_HOST}`;
export const PAT_PREFIX = 'sup_pat_';
export const DEFAULT_WAIT_SECONDS = 1800;
export const SITE_CLONE_WEEKLY_QUOTA_KEY = 'site_clone_weekly';
