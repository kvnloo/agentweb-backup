/** ENG-3814: from Databricks, a post promoted on a running X line item could go live without the user's approval. */
jest.mock('../zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, type XAdsWriteDeps } from '../xAdsToolkitWrites';
import { withDatabricksApprovalLink } from '../zomaDatabricksApproval';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };
const promote = { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['1850000000000000009'] };

function xWith(entityStatus: string | undefined) {
  const lineItem: Record<string, unknown> = { id: 'l1', name: 'LI', campaign_id: 'c1', entity_status: entityStatus };
  const request = jest.fn(async (_call: { method?: string }) => ({ data: { ...lineItem } }));
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined), assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    request, listAll: jest.fn().mockResolvedValue([]), spendCeilingPolicy: () => null,
    secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(),
  } as unknown as XAdsWriteDeps;
  const run = (args: object): Promise<any> => executeXAdsWrite('u1', args as any, session, 'USD', deps);
  return { lineItem, request, run };
}
const onDatabricks = (preview: unknown): any => withDatabricksApprovalLink(preview, 'u1', 'x_ads_write', {
  now: () => NOW, backendUrl: () => 'https://api.example.test', secret: () => 'test-secret',
});

it.each(['ACTIVE', 'DRAFT', undefined])('line item %s: the user has to approve in the browser', async (status) => {
  const result = onDatabricks(await xWith(status).run(promote));
  expect(result.approval_required).toBe(true);
  expect(result.approval_url).toContain('/api/zoma/approve?d=');
  expect(result.approval_code).toBeUndefined();
});

it('line item PAUSED: nothing can spend, so the preview carries the code', async () => {
  const result = onDatabricks(await xWith('PAUSED').run(promote));
  expect(result.approval_required).toBe(false);
  expect(result.approval_code).toMatch(/^ZA-/);
});

it('a preview made while the line item was PAUSED no longer works once it is running', async () => {
  const x = xWith('PAUSED');
  const { preview_token } = await x.run(promote);
  x.lineItem.entity_status = 'ACTIVE';
  await expect(x.run({ ...promote, confirm: true, preview_token })).rejects.toThrow(/preview_token/);
  expect(x.request.mock.calls.every(([call]) => (call.method ?? 'GET') === 'GET')).toBe(true);
});
