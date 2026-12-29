/** ENG-3947: a temporary Meta error is no rejected value, so the next step allows one retry instead of "do not retry it unchanged". */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import { zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';

const RETRY_ONCE = 'Fix what the error above names, then retry once.';
const REJECTED_VALUE = 'Meta rejected a value in this request';

describe('ENG-3947: the next step after a temporary Meta error', () => {
  it.each([
    'Meta refused the ARCHIVE: An unexpected error has occurred. Please retry your request later.. Nothing was changed.',
    'Meta refused the request: An unexpected error has occurred. Please retry your request later. (code 2, fbtrace_id A)',
    'Meta refused this read: An unknown error occurred (code 1, subcode 99, fbtrace_id A)',
    '(#1) An unknown error occurred. Meta is temporarily unavailable or throttling; try again shortly.',
    'Meta refused the feed: Service temporarily unavailable.',
    'Meta refused the request: User request limit reached (code 17, subcode 2446079, fbtrace_id A)',
    '(#80004) There have been too many calls to this ad-account.',
    "Meta refused the ARCHIVE: Meta's answer could not be read. Nothing was changed.",
    'Meta refused the DELETE: Meta request failed. Nothing was changed.',
    'Meta refused the ARCHIVE: The request was made but no response was received. Nothing was changed.',
  ])('allows one retry: %s', (message) => {
    expect(zomaErrorNextStep(message)).toContain(RETRY_ONCE);
  });

  it('allows one retry of an archive that Meta could not handle and that changed nothing', async () => {
    const outage = Object.assign(new Error('An unexpected error has occurred. Please retry your request later.'), { response: { status: 500 } });
    const deps = {
      assertReady: async () => undefined,
      listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_management'] } }],
      readNode: async () => ({ id: '900', name: 'Spring', status: 'PAUSED', effective_status: 'PAUSED' }),
      recentSpend: async () => 0,
      archive: async () => { throw outage; },
      secret: () => 'test-secret',
      now: () => 1_800_000_000_000,
      consumedTokens: new Map(),
      shadowClassify: () => undefined,
    } as unknown as MetaToolkitLifecycleDeps;
    const args = { entity_type: 'CAMPAIGN', action: 'ARCHIVE', account_id: '111', campaign_id: '900' };
    const preview: any = await executeMetaToolkitLifecycle('u1', args, deps);
    const confirm = { ...args, confirm: true, preview_token: preview.preview_token };
    const result: any = await executeMetaToolkitLifecycle('u1', confirm, deps);
    expect(result).toMatchObject({ success: false, status: 'FAILED' });
    expect(zomaNextStep('meta_ads_delete', confirm, result)).toContain(RETRY_ONCE);
  });

  it.each([
    'Meta refused the request: Invalid parameter (code 100, subcode 1885183, fbtrace_id A)',
    'Meta refused the change: Meta request failed (code 100, fbtrace_id A)',
    '(#100) An unknown error occurred: bad targeting',
    'Meta refused the ARCHIVE: Invalid parameter. Nothing was changed.',
  ])('still asks to correct a rejected value: %s', (message) => {
    expect(zomaErrorNextStep(message)).toContain(REJECTED_VALUE);
  });

  it('still names a missing permission, an expired login and an unconfirmed change', () => {
    expect(zomaErrorNextStep('(#200) Requires business_management permission')).toContain('Meta refused this for a permission on its side');
    expect(zomaErrorNextStep('Error validating access token: session has expired (code 190, fbtrace_id A)')).toContain('Call zoma_status');
    expect(zomaNextStep('meta_ads_write', { confirm: true }, { success: false, verification: 'UNCONFIRMED', message: 'An unexpected error has occurred.' }))
      .toContain('Re-read the object (GET) before retrying');
  });
});
