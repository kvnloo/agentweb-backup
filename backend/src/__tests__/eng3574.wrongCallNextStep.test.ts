/**
 * ENG-3574: a call the tool cannot take (an action it does not have, or confirm / preview_token on a tool without a
 * preview) gets the general next step. It used to get "get a fresh PREVIEW, show it to the user, confirm".
 */
import { assertLinkedInAdsToolkitCall } from '../mcp/linkedInAdsToolkitManifest';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';
import { resolveSplitAdsToolCall } from '../mcp/zomaSplitAdsTools';

const GENERAL = zomaErrorNextStep('Campaign 123 not found.');
const FRESH_PREVIEW = 'Call again without confirm to get a fresh PREVIEW, show it to the user, and confirm only after they approve it.';

const refusal = (name: string, args: any): string => {
  try {
    resolveSplitAdsToolCall(name, args);
  } catch (e: any) {
    return e.message;
  }
  throw new Error('not refused');
};

describe('ENG-3574 zomaErrorNextStep', () => {
  it('the general step is not the preview one', () => {
    expect(GENERAL).toMatch(/^Fix what the error above names, then retry once\./);
  });

  it.each([
    ['no action', {}],
    ['an unknown action', { action: 'FETCH' }],
    ['an action of the write tool', { action: 'CREATE' }],
  ])('meta_ads_read with %s', (_label, args) => {
    const message = refusal('meta_ads_read', args);
    expect(message).toContain('PREVIEW');
    expect(zomaErrorNextStep(message)).toBe(GENERAL);
    expect(zomaErrorNextStep(message, { databricks: true })).toBe(GENERAL);
  });

  it.each(['meta_ads_read', 'google_ads_read', 'zoma_audiences_read'])('%s with a preview_token', (name) => {
    expect(zomaErrorNextStep(refusal(name, { action: 'LIST', confirm: true, preview_token: 't' }))).toBe(GENERAL);
  });

  it('linkedin_ads_read with a preview_token', () => {
    let message = '';
    try {
      assertLinkedInAdsToolkitCall('linkedin_ads_read', { action: 'LIST_ACCOUNTS', preview_token: 't' });
    } catch (e: any) {
      message = e.message;
    }
    expect(message).toBe('linkedin_ads_read does not accept: preview_token.');
    expect(zomaErrorNextStep(message)).toBe(GENERAL);
  });

  it('a catalog tool without a preview, called with confirm', () => {
    expect(zomaErrorNextStep('meta_product_feed_create takes no confirm / preview_token.')).toBe(GENERAL);
  });

  it.each([
    'preview_token is missing, expired, or does not match these arguments (or the object changed since the preview). Get a fresh PREVIEW. Nothing was sent.',
    'This preview_token was already used. Get a fresh PREVIEW. Nothing was sent.',
    'This preview_token was already used. Run a new preview for another change.',
  ])('a preview_token that cannot be used still gets a fresh preview: "%s"', (message) => {
    expect(zomaErrorNextStep(message)).toBe(FRESH_PREVIEW);
  });
});
