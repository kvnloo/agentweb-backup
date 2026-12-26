/**
 * ENG-3321 (ENG-2887.4): Zoma launch error-recovery and support-escalation response contract.
 *
 * Fills the gaps the ENG-3304 launch-failure suites leave open (they cover 4xx, 5xx, timeouts,
 * thrown dispatch and partial creation per provider):
 *  - a provider RATE LIMIT on CAMPAIGN CREATE is never reported as success, keeps the provider's
 *    own reason, sends exactly one request, and a second confirm with the same preview_token
 *    sends nothing more (launch state is not corrupted by a retry);
 *  - a TERMINAL failure (auth / permission) carries a readable reason for support, and neither
 *    it nor the preview carries the credentials Zoma holds (HMAC signing secret, stored access
 *    token, X OAuth credentials).
 *
 * NOT asserted, because it does not hold today (tracked in ENG-3449): no response
 * carries a machine-readable `retryable` marker, and provider error text is passed through
 * unscrubbed, so a credential echoed by the provider itself would reach the caller.
 *
 * Offline: Meta, Google and X are faked behind the injected deps. No network, no DynamoDB.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { XAdsApiError } from '../services/xAdsClient';

const NOW = Date.parse('2026-12-10T00:00:00Z');
const HMAC_SECRET = 'hmac-SECRET-do-not-leak';
const META_TOKEN = 'EAAB-SECRET-ACCESS-TOKEN';
const X_CREDS = { consumerKey: 'CK-SECRET-KEY', consumerSecret: 'CS-SECRET-VAL', token: 'XT-SECRET-TOKEN', tokenSecret: 'XTS-SECRET-VAL' };
const HELD_SECRETS = [HMAC_SECRET, META_TOKEN, ...Object.values(X_CREDS)];

/** Everything the caller can see from an outcome, whether it was returned or thrown. */
const visible = (outcome: any): string =>
  outcome instanceof Error ? `${outcome.name} ${outcome.message} ${JSON.stringify(outcome)}` : JSON.stringify(outcome);

const expectNoHeldSecrets = (outcome: any) => {
  for (const s of HELD_SECRETS) expect(visible(outcome)).not.toContain(s);
};
const expectNotSuccess = (outcome: any) => {
  if (outcome instanceof Error) return; // a refusal is thrown, never a success envelope
  expect(outcome.success).toBe(false);
  expect(outcome.verification).not.toBe('CONFIRMED');
};
const reasonOf = (outcome: any): string => String(outcome?.message ?? '');

// ── Google ──────────────────────────────────────────────────────────────────────────────
const CID = '1234567890';
const BUDGET = `customers/${CID}/campaignBudgets/55`;
const googleArgs = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Black Friday', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'TARGET_SPEND' };

function googleRun(failure: Record<string, unknown>) {
  const dispatch = jest.fn().mockResolvedValue(failure);
  const d: GoogleToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    read: jest.fn(async (_u: string, _c: string, _k: string, rn: string) =>
      rn === BUDGET ? { resourceName: BUDGET, name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0 } : null),
    dispatch,
    spendCeilingPolicy: () => null,
    secret: () => HMAC_SECRET,
    now: () => NOW,
    consumedTokens: new Map(),
  };
  const call = (args: any) => executeGoogleToolkitWrite('u1', args, 'USD', d).catch((e) => e);
  return { call, sends: () => dispatch.mock.calls.length, args: googleArgs };
}

// ── Meta ────────────────────────────────────────────────────────────────────────────────
const metaArgs = { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'Phoenix Leads', objective: 'OUTCOME_LEADS', daily_budget: 50 } };

function metaRun(dispatch: jest.Mock) {
  const d: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: META_TOKEN, ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } },
    ]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({
      params: { ...params, daily_budget: 5000 }, currency: 'USD', confirmation: ' (money submitted: daily_budget: $50.00)',
    })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true,
      awaitingUserConfirmation: true,
      summary: `${action} ${entity} on ${accountId}`,
      metaWriteManifestDigest: 'internal-digest',
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch,
    readBack: jest.fn().mockResolvedValue({ id: '999', status: 'PAUSED', effective_status: 'PAUSED', daily_budget: '5000' }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => HMAC_SECRET,
    now: () => NOW,
    consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps;
  const call = (args: any) => executeMetaToolkitWrite('u1', args, d).catch((e) => e);
  return { call, sends: () => dispatch.mock.calls.length, args: metaArgs };
}
const metaResult = (error: string, statusCode: number) => jest.fn().mockResolvedValue({ result: { success: false, error, statusCode } });

// ── X ───────────────────────────────────────────────────────────────────────────────────
const X_SESSION = { accountId: 'acc1', credentials: X_CREDS };
const FI = { id: 'fi1', entity_status: 'ACTIVE', currency: 'USD', funded_amount_local_micro: 1 };
const xArgs = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Black Friday', funding_instrument_id: 'fi1' };

function xRun(message: string, status: number) {
  const request = jest.fn(async ({ method = 'GET', path }: any) => {
    if (method === 'GET' && path === '/accounts/acc1/funding_instruments/fi1') return { data: { ...FI } };
    if (method === 'POST' && path === '/accounts/acc1/campaigns') throw new XAdsApiError(message, status);
    throw new Error(`unexpected ${method} ${path}`);
  });
  const d: XAdsWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    request: request as any,
    listAll: jest.fn(async ({ path }: any) => (path.endsWith('funding_instruments') ? [FI] : [])) as any,
    spendCeilingPolicy: () => null,
    secret: () => HMAC_SECRET,
    now: () => NOW,
    consumedTokens: new Map(),
  };
  const call = (args: any) => executeXAdsWrite('u1', args, X_SESSION, 'USD', d).catch((e) => e);
  return { call, sends: () => request.mock.calls.filter((c: any[]) => c[0]?.method === 'POST').length, args: xArgs };
}

type Run = { call: (args: any) => Promise<any>; sends: () => number; args: Record<string, unknown> };

/** PREVIEW, then confirm twice with the same token. */
async function previewConfirmTwice(run: Run) {
  const preview = await run.call(run.args);
  expect(preview.status).toBe('PREVIEW');
  expect(run.sends()).toBe(0);
  const confirmArgs = { ...run.args, confirm: true, preview_token: preview.preview_token };
  const first = await run.call(confirmArgs);
  const sendsAfterFirst = run.sends();
  const second = await run.call(confirmArgs);
  return { preview, first, second, sendsAfterFirst };
}

describe('ENG-3321 a provider rate limit is never success and a retry cannot double-send', () => {
  const cases: Array<[string, () => Run, RegExp]> = [
    ['Google 429 RESOURCE_EXHAUSTED', () => googleRun({ success: false, code: 429, error: 'RESOURCE_EXHAUSTED: Too many requests. Retry in 30 seconds.' }), /RESOURCE_EXHAUSTED.*Retry in 30 seconds/],
    ['Meta (#17) user request limit, HTTP 429', () => metaRun(metaResult('(#17) User request limit reached', 429)), /User request limit reached/],
    ['Meta (#4) app request limit, HTTP 400', () => metaRun(metaResult('(#4) Application request limit reached', 400)), /Application request limit reached/],
    ['Meta 429 thrown by the HTTP client', () => metaRun(jest.fn().mockRejectedValue(new Error('Request failed with status code 429'))), /UNCONFIRMED.*status code 429.*do not retry blindly/i],
    ['X 429 TOO_MANY_REQUESTS', () => xRun('X Ads API 429: TOO_MANY_REQUESTS', 429), /TOO_MANY_REQUESTS/],
  ];

  it.each(cases)('%s', async (_name, make, reason) => {
    const run = make();
    const { first, second, sendsAfterFirst } = await previewConfirmTwice(run);

    expectNotSuccess(first);
    expect(reasonOf(first)).toMatch(reason);
    expect(reasonOf(first)).not.toMatch(/created successfully|confirmed by read-back/i);

    // Exactly one request reached the provider, and re-confirming the same token sends no more.
    expect(sendsAfterFirst).toBe(1);
    expect(run.sends()).toBe(1);
    expectNotSuccess(second);
    expect(visible(second)).toMatch(/already (used|confirmed)/);

    expectNoHeldSecrets(first);
    expectNoHeldSecrets(second);
  });
});

describe('ENG-3321 a terminal launch failure is diagnosable and carries no held credentials', () => {
  const cases: Array<[string, () => Run, RegExp]> = [
    ['Google 401 UNAUTHENTICATED', () => googleRun({ success: false, code: 401, error: 'UNAUTHENTICATED: Request had invalid authentication credentials.' }), /UNAUTHENTICATED/],
    ['Google 403 PERMISSION_DENIED', () => googleRun({ success: false, code: 403, error: 'PERMISSION_DENIED: The caller does not have permission' }), /PERMISSION_DENIED/],
    ['Meta (#190) expired token', () => metaRun(metaResult('(#190) Error validating access token: Session has expired', 401)), /#190.*Session has expired/],
    ['Meta (#200) permissions error', () => metaRun(metaResult('(#200) Permissions error', 403)), /#200.*Permissions error/],
    ['X 401 UNAUTHORIZED_ACCESS', () => xRun('X Ads API 401: UNAUTHORIZED_ACCESS', 401), /401: UNAUTHORIZED_ACCESS/],
    ['X 403 ACCOUNT_SUSPENDED', () => xRun('X Ads API 403: ACCOUNT_SUSPENDED', 403), /403: ACCOUNT_SUSPENDED/],
  ];

  it.each(cases)('%s', async (_name, make, reason) => {
    const run = make();
    const { preview, first, second } = await previewConfirmTwice(run);

    expectNotSuccess(first);
    expect(reasonOf(first)).toMatch(reason);
    expect(run.sends()).toBe(1);

    // Returned envelopes are plain JSON a support engineer can read: a definite failure state plus the reason.
    if (!(first instanceof Error)) {
      expect(first.status === 'FAILED' || first.verification === 'UNCONFIRMED').toBe(true);
      expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    } else if (first instanceof XAdsApiError) {
      // Only X's 401 is passed on as it is: the gateway decides whether to ask for a reconnect (ENG-3502).
      expect(first.status).toBe(401);
    } else {
      expect(first).toBeInstanceOf(MetaToolkitRefusal);
    }

    for (const outcome of [preview, first, second]) expectNoHeldSecrets(outcome);
  });

  it('the preview_token is opaque: it does not embed the signing secret or stored credentials', async () => {
    for (const run of [googleRun({ success: false, error: 'x' }), metaRun(metaResult('x', 400)), xRun('X Ads API 400: x', 400)]) {
      const preview = await run.call(run.args);
      expect(typeof preview.preview_token).toBe('string');
      const decoded = Buffer.from(String(preview.preview_token).split('.').join(''), 'base64').toString('latin1');
      for (const s of HELD_SECRETS) {
        expect(String(preview.preview_token)).not.toContain(s);
        expect(decoded).not.toContain(s);
      }
    }
  });
});
