/**
 * ENG-3565: after a change that was sent but not confirmed, the next step is to look before retrying, also when the
 * tool reports success:false (all write tools do). "Retry once" could create a duplicate.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';
import { XAdsApiError } from '../services/xAdsClient';

const LOOK_FIRST = (v: string) => `The change was sent but not confirmed (${v}). Re-read the object (GET) before retrying so nothing is duplicated.`;
const WRITE_TOOLS = [
  'meta_ads_write', 'call_meta_marketing_api', 'zoma_audiences_write', 'meta_product_create', 'ads_boost_ig_post',
  'google_ads_write', 'call_google_ads_api', 'youtube_ads_write', 'linkedin_ads_write', 'x_ads_write',
];

describe('ENG-3565 zomaNextStep', () => {
  describe.each(WRITE_TOOLS)('%s', (tool) => {
    it.each(['UNCONFIRMED', 'MISMATCH'])('a failed result that is %s says to look before retrying', (verification) => {
      const result = { success: false, verification, message: 'The platform did not give a definite answer.' };
      expect(zomaNextStep(tool, { confirm: true }, result)).toBe(LOOK_FIRST(verification));
      expect(zomaNextStep(tool, { confirm: true }, result, { databricks: true })).toBe(LOOK_FIRST(verification));
    });
  });

  // These words route a plain failure to "fix it and retry"; the change may still have been made.
  it.each([
    ['a permission', '(#200) Requires business_management permission'],
    ['a rejected value', 'Invalid parameter (code 100)'],
    ['a payment method', 'No Payment Method: Update payment method'],
    ['a preview', 'Get a fresh PREVIEW'],
    ['nothing', undefined],
  ])('an unconfirmed change whose message names %s still says to look first', (_label, message) => {
    expect(zomaNextStep('meta_ads_write', { confirm: true }, { success: false, verification: 'UNCONFIRMED', message })).toBe(LOOK_FIRST('UNCONFIRMED'));
  });

  it.each(['Campaign 123 not found.', 'Meta is not connected', '(#100) Invalid parameter', ''])('a failure without a verification keeps its next step: "%s"', (message) => {
    expect(zomaNextStep('meta_ads_write', { confirm: true }, { success: false, message })).toBe(zomaErrorNextStep(message));
  });

  it('a result with its own next step, and one waiting on Meta\'s terms, keep theirs', () => {
    expect(zomaNextStep('x_ads_write', {}, { success: false, verification: 'UNCONFIRMED', next_step: 'Check ads.x.com.' })).toBeNull();
    const terms = { success: false, verification: 'MISMATCH', status: 'TERMS_NOT_ACCEPTED', terms_url: 'https://business.facebook.com/ads/manage/customaudiences/tos/' };
    expect(zomaNextStep('zoma_audiences_write', {}, terms)).toMatch(/^Give the user terms_url/);
  });
});

it('ENG-3565: a confirmed X pause that X never answers comes with the look-first step', async () => {
  const campaign = { id: 'c1', name: 'Launch', entity_status: 'ACTIVE' };
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    request: jest.fn(async ({ method = 'GET' }: any) => {
      if (method !== 'GET') throw new XAdsApiError('X Ads API 503: unavailable', 503);
      return { data: campaign };
    }),
    listAll: jest.fn(async () => []),
    spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => Date.parse('2026-12-22T00:00:00Z'), consumedTokens: new Map(),
  } as unknown as XAdsWriteDeps;
  const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };
  const args = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' };
  const preview: any = await executeXAdsWrite('u1', args, session, 'USD', deps);
  const confirmed = { ...args, confirm: true, preview_token: preview.preview_token };
  const result: any = await executeXAdsWrite('u1', confirmed, session, 'USD', deps);
  expect(result).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  expect(zomaNextStep('x_ads_write', confirmed, result)).toBe(LOOK_FIRST('UNCONFIRMED'));
});
