/**
 * Databricks stage 2: what the user reads on the approval page. Acceptance (Manan, 2026-12-21): the page shows
 * the change in plain words (title, labelled rows, money in the account currency, the status) and never the
 * agent-facing preview text (instructions such as PAUSE_AND_VERIFY, raw field names, minor units). The review
 * reaches only the approval page: the gateway seals it into approval_url and strips it from every result.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import {
  asChangeReview,
  changeReview,
  metaChangeReview,
  reviewFromPreviewLines,
  withoutPreviewInternals,
} from '../mcp/zomaChangeReview';
import { previewResponse } from '../mcp/zomaWriteGuard';
import { openApprovalRequest, sealApprovalRequest } from '../mcp/zomaDatabricksApproval';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { getJwtSecret } from '../config/jwt';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { normalizeMetaMoney } from '../services/metaService';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const AGENT_ONLY = /PAUSE_AND_VERIFY|minor currency units|daily_budget|PREVIEW —/;

describe('metaChangeReview', () => {
  const raise = {
    entity: 'CAMPAIGN', action: 'UPDATE', accountId: '1339414687604223', accountName: 'Manan Varma',
    params: { daily_budget: 31 }, minorParams: { daily_budget: 3100 }, currency: 'USD',
    prior: { name: 'B2B SaaS - Leads Acquisition', status: 'PAUSED', daily_budget: '3000' },
  };

  it('describes a budget raise in plain words (the 2026-12-21 prod change)', () => {
    const review = metaChangeReview(raise);
    expect(review.title).toBe('Raise the daily budget');
    expect(review.rows).toEqual([
      { label: 'Campaign', value: 'B2B SaaS - Leads Acquisition' },
      { label: 'Ad account', value: 'Manan Varma (1339414687604223)' },
      { label: 'Daily budget', value: '$30.00 → $31.00 (+$1.00 a day)' },
      { label: 'Status', value: 'Stays paused' },
    ]);
    expect(review.notes).toEqual([]);
    expect(JSON.stringify(review)).not.toMatch(AGENT_ONLY);
  });

  it('says lower for a cut, uses the account currency offset, and names a turn-on as one', () => {
    expect(metaChangeReview({ ...raise, params: { daily_budget: 20 }, minorParams: { daily_budget: 2000 } }).title).toBe('Lower the daily budget');
    const yen = metaChangeReview({ ...raise, currency: 'JPY', params: { daily_budget: 5000 }, minorParams: { daily_budget: 5000 }, prior: { ...raise.prior, daily_budget: '3000' } });
    expect(yen.rows.find((r) => r.label === 'Daily budget')!.value).toBe('¥3,000.00 → ¥5,000.00 (+¥2,000.00 a day)');
    const on = metaChangeReview({ ...raise, params: { status: 'ACTIVE' }, minorParams: { status: 'ACTIVE' } });
    expect(on.title).toBe('Turn on this campaign');
    expect(on.rows.find((r) => r.label === 'Status')!.value).toMatch(/^Turns on: starts delivering and spending/);
  });

  it('never guesses a current value it could not read', () => {
    const review = metaChangeReview({ ...raise, prior: null });
    expect(review.title).toBe('Change the daily budget');
    expect(review.rows.find((r) => r.label === 'Daily budget')!.value).toBe('$31.00 (current amount could not be read)');
    expect(review.rows.find((r) => r.label === 'Status')!.value).toBe('Unchanged');
  });

  it('keeps the warnings the user must see as notes', () => {
    const review = metaChangeReview({ ...raise, entity: 'AD_SET', params: { targeting: { age_min: 30 } }, minorParams: { targeting: { age_min: 30 } }, notes: ['The new targeting replaces the current targeting completely.', ''] });
    expect(review.title).toBe('Change this ad set');
    expect(review.rows).toContainEqual({ label: 'Targeting', value: 'Replaced with: ages 30 and up' });
    expect(review.notes).toEqual(['The new targeting replaces the current targeting completely.']);
  });
});

describe('reviewFromPreviewLines (providers whose preview lines are written for people)', () => {
  it('turns a Google budget change into a title and rows', () => {
    const review = reviewFromPreviewLines([
      'PREVIEW — nothing has changed yet.',
      'Change budget "Main": $30.00 → $31.00.',
      'Status: unchanged.',
    ]);
    expect(review).toEqual({ title: 'Change budget "Main": $30.00 → $31.00', rows: [{ label: 'Status', value: 'unchanged' }], notes: [] });
  });

  it('drops sentences addressed to the agent and keeps the rest', () => {
    const review = reviewFromPreviewLines([
      'PREVIEW — nothing has changed yet.',
      'Change line item "Q4".',
      'Daily budget: $10.00 → $12.00.',
      'Budget is high. PAUSE_AND_VERIFY: offer to pause delivery first.',
      'Status stays PAUSED.',
      'Changes (current → proposed):\n- bid_amount: 100 → 120',
    ]);
    expect(review.title).toBe('Change line item "Q4"');
    expect(review.rows).toEqual([
      { label: 'Daily budget', value: '$10.00 → $12.00' },
      { label: 'Status', value: 'Stays paused' },
      { label: 'Bid amount', value: '100 → 120' },
    ]);
    expect(review.notes).toEqual(['Budget is high.']);
  });

  it('is what previewResponse attaches when a provider does not build its own review', () => {
    const r: any = previewResponse({ secret: 's', userId: 'u1', now: NOW, fingerprint: 'f', preview: 'PREVIEW — nothing has changed yet.\nPause campaign "A": ACTIVE → PAUSED.' });
    expect(r.review).toEqual({ title: 'Pause campaign "A": ACTIVE → PAUSED', rows: [], notes: [] });
    const own = changeReview('Raise the daily budget', [{ label: 'Daily budget', value: '$1.00 → $2.00' }]);
    expect((previewResponse({ secret: 's', userId: 'u1', now: NOW, fingerprint: 'f', preview: 'x', review: own }) as any).review).toBe(own);
  });
});

describe('the review in the approval link', () => {
  it('is sealed in place of the agent-facing text, and a full-size review still fits the link', () => {
    const long = 'x'.repeat(1000);
    const big = changeReview(long, Array.from({ length: 30 }, () => ({ label: long, value: long })), [long, long, long, long, long]);
    const sealed = sealApprovalRequest('s', { userId: 'u1', previewToken: 'v1.9.t', preview: long, review: big, toolName: 'meta_ads_write', exp: NOW + 60_000 });
    expect(sealed.length).toBeLessThan(6000);
    const opened = openApprovalRequest('s', sealed, NOW)!;
    expect(opened.review).toEqual(big);
    expect(opened.preview).toBe('');
    // Without a review the text is kept as the fallback.
    const plain = openApprovalRequest('s', sealApprovalRequest('s', { userId: 'u1', previewToken: 'v1.9.t', preview: 'text', toolName: 't', exp: NOW + 60_000 }), NOW)!;
    expect(plain).toMatchObject({ preview: 'text', review: null });
  });

  it('accepts only a well-formed review', () => {
    expect(asChangeReview({ title: 't', rows: [{ label: 'a', value: 'b' }, { label: 1 }], notes: ['n', 2] })).toEqual({ title: 't', rows: [{ label: 'a', value: 'b' }], notes: ['n'] });
    expect(asChangeReview({ title: 't' })).toBeNull();
    expect(asChangeReview('x')).toBeNull();
  });

  it('is stripped from what an agent receives', () => {
    expect(withoutPreviewInternals({ status: 'PREVIEW', review: { title: 't' } })).toEqual({ status: 'PREVIEW' });
    expect(withoutPreviewInternals({ rows: [] })).toEqual({ rows: [] });
  });
});

describe('gateway', () => {
  const DATABRICKS_REDIRECT = 'https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html';
  const token = `v1.${Date.parse('2026-11-12T00:15:00Z')}.mac`;
  const review = changeReview('Turn on this campaign', [{ label: 'Campaign', value: 'Spring sale' }]);
  const activate = { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { status: 'ACTIVE' } };

  function deps(redirectUris: string[]) {
    return {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
      validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } }]),
      recordUsage: jest.fn().mockResolvedValue(undefined),
      recordWrite: jest.fn().mockResolvedValue(undefined),
      now: () => Date.parse('2026-11-12T00:00:00Z'),
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
      executeWrite: jest.fn().mockResolvedValue({ status: 'PREVIEW', preview: 'agent text', preview_token: token, review }),
      assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
      getOAuthClientRedirectUris: jest.fn().mockResolvedValue(redirectUris),
    } as unknown as MetaToolkitGatewayDeps;
  }

  it('seals the review into a Databricks approval link and strips it from the result', async () => {
    const result: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_ads_write', args: activate }, deps([DATABRICKS_REDIRECT]));
    expect(result.review).toBeUndefined();
    const sealed = new URL(result.approval_url).searchParams.get('d');
    expect(openApprovalRequest(getJwtSecret(), sealed, Date.parse('2026-11-12T00:00:00Z'))!.review).toEqual(review);
  });

  it('strips it for every other client too', async () => {
    const result: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_ads_write', args: activate }, deps(['https://claude.ai/api/mcp/auth_callback']));
    expect(result).toEqual({ status: 'PREVIEW', preview: 'agent text', preview_token: token });
  });
});

describe('meta_ads_write attaches its own review to the preview', () => {
  it('builds it from the change (names, money, status), not from the agent-facing text', async () => {
    const deps = {
      assertReady: jest.fn().mockResolvedValue(undefined),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', account_name: 'Acme Ads', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }]),
      previewMoney: jest.fn(async (_u: string, _a: string, params: any) => {
        const m = normalizeMetaMoney(params.daily_budget, 'USD');
        return { params: { ...params, daily_budget: m.minorUnits }, currency: 'USD', confirmation: ` (money submitted: daily_budget: ${m.description})` };
      }),
      preview: jest.fn(async () => ({ success: true, awaitingUserConfirmation: true, summary: 'UPDATE campaign. PAUSE_AND_VERIFY: offer to pause first.', metaWriteDispatch: {} })),
      dispatch: jest.fn(),
      readBack: jest.fn().mockResolvedValue({ id: '5', name: 'Spring sale', status: 'PAUSED', daily_budget: '3000', bid_strategy: 'LOWEST_COST_WITHOUT_CAP' }),
      assertCreativeOwned: jest.fn(),
      spendCeilingPolicy: () => null,
      secret: () => 'test-secret',
      now: () => NOW,
      consumedTokens: new Map(),
    } as unknown as MetaToolkitWriteDeps;
    const result: any = await executeMetaToolkitWrite('u1', { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '5', params: { daily_budget: 45 } }, deps);
    expect(result.status).toBe('PREVIEW');
    expect(result.preview).toContain('PAUSE_AND_VERIFY');
    expect(result.review).toEqual({
      title: 'Raise the daily budget',
      rows: [
        { label: 'Campaign', value: 'Spring sale' },
        { label: 'Ad account', value: 'Acme Ads (111)' },
        { label: 'Daily budget', value: '$30.00 → $45.00 (+$15.00 a day)' },
        { label: 'Status', value: 'Stays paused' },
      ],
      notes: [],
    });
  });
});
