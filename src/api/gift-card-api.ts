/** 渠道礼品卡接口与响应校验。@author xiuyu.yi */
import { z } from 'zod';
import { CliError } from '../output/exit-codes.js';
import { parseWire } from '../contracts/node-wire.js';
import type { ApiClient } from '../transport/api-client.js';

const channelGiftCardResponse = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('AUTHORIZATION_REQUIRED'),
    authorizeUrl: z
      .string()
      .url()
      .refine((value) => {
        const url = URL.parse(value);
        return url?.protocol === 'https:' && !url.username && !url.password;
      }),
  }),
  z.object({ state: z.literal('ISSUED'), code: z.string().min(1) }),
  z.object({ state: z.literal('INELIGIBLE') }),
]);

export async function issueChannelGiftCard(client: ApiClient) {
  return parseWire(
    channelGiftCardResponse,
    await client.call('/api/uxa-center/ecommerce/ChannelGiftCard/issue', {}, true),
  );
}

export async function redeemGiftCard(client: ApiClient, code: string) {
  const result = await client.call(
    '/api/uxa-center/ecommerce/OrderCommand/redeemOrder',
    { redeemCode: code },
    true,
  );
  const redeemed = parseWire(z.boolean(), result);
  if (!redeemed) {
    throw new CliError('BUSINESS_ERROR', '礼品卡兑换未完成');
  }
  return redeemed;
}
