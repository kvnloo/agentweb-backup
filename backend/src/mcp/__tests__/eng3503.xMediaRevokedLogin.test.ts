/**
 * ENG-3503: X stops accepting a customer's login (HTTP 401) during MEDIA UPLOAD. Every X step must
 * ask for an X reconnect when the login is gone, and keep the media_key guidance when it is not.
 * Runs the real gateway, write executor, X client and chunked uploader; X is faked at fetch.
 */
process.env.ZOMA_X_ADS_ENABLED = 'true';
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/connectedAccountsDb', () => ({ updateAccountConfig: jest.fn() }));

import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { handleXAdsToolkitCall, type XAdsToolkitGatewayDeps } from '../xAdsToolkitGateway';
import { defaultXAdsWriteDeps, executeXAdsWrite } from '../xAdsToolkitWrites';
import * as onboarding from '../zomaOnboarding';

const RECONNECT = 'The X Ads connection for this account was revoked or expired. Reconnect X Ads.';
const KEY = '3_150';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const UPLOAD = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' };
const RECHECK = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_key: KEY };

type Step = 'owners' | 'init' | 'append' | 'finalize' | 'status' | 'lookup' | 'add' | 'readBack';
class AccessError extends Error {}

/** X with one failing step. `accountList` is what the login check sees. */
function fakeX(failing: Step, status: number, accountList: number) {
  const steps: string[] = [];
  let inLibrary = false;
  (global as any).fetch = jest.fn(async (raw: string, init: any) => {
    const { pathname } = new URL(raw);
    const reply = (step: string, body: unknown, forced?: number) => {
      steps.push(step);
      const code = forced ?? (step === failing ? status : 200);
      if (code === 0) throw new Error('ECONNRESET');
      return { status: code, text: async () => (code >= 300 ? JSON.stringify({ errors: [{ code: 'X_CODE', message: `answer ${code}` }] }) : typeof body === 'string' ? body : JSON.stringify(body)) };
    };
    if (pathname.endsWith('/oauth/request_token')) return reply('appKeys', 'oauth_token=rt&oauth_token_secret=rs&oauth_callback_confirmed=true');
    if (pathname.endsWith('/accounts')) return reply('loginCheck', { data: [{ id: 'acc1' }] }, accountList);
    if (pathname.endsWith('/promotable_users')) return reply('owners', { data: [{ user_id: '42', promotable_user_type: 'FULL' }] });
    if (pathname.endsWith('/initialize')) return reply('init', { data: { id: '150', media_key: KEY } });
    if (pathname.endsWith('/append')) return reply('append', { data: {} });
    if (pathname.endsWith('/finalize')) {
      const processing = failing === 'status' ? { processing_info: { state: 'pending', check_after_secs: 0 } } : {};
      return reply('finalize', { data: { id: '150', media_key: KEY, ...processing } });
    }
    if (pathname.endsWith('/media_library') && init.method === 'POST') {
      const answer = reply('add', { data: { media_key: KEY } });
      inLibrary = answer.status === 200;
      return answer;
    }
    if (pathname.includes('/media_library/')) {
      if (inLibrary) return reply('readBack', { data: { media_key: KEY, media_type: 'IMAGE' } });
      return reply('lookup', {}, failing === 'lookup' ? status : 404);
    }
    return reply('status', { data: { id: '150', processing_info: { state: 'succeeded' } } });
  });
  return steps;
}

const account: any = {
  platform: 'x_ads', account_id: 'acc1', userId: 'u1',
  config: { account_type: 'x_ads', ad_account_id: 'acc1', currency: 'USD', token_expires_at: 0, access_token: 't', access_token_secret: 'ts' },
};

function run(args: any, openMedia?: () => Promise<any>) {
  const deps = {
    listAccounts: async () => [account],
    now: () => 1_800_000_000_000,
    meter: jest.fn().mockResolvedValue(true),
    recordWrite: jest.fn().mockResolvedValue(true),
    accessError: (message: string) => new AccessError(message),
    getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }),
    decrypt: (v: string) => v,
    markNeedsReconnect: jest.fn().mockResolvedValue(undefined),
    // Only the file download is replaced: it is not an X call.
    ...(args.media_url ? {
      executeWrite: (userId: string, a: any, session: any, currency: string, extra: any) => executeXAdsWrite(userId, a, session, currency, {
        ...defaultXAdsWriteDeps,
        resolveMediaUrl: async () => 'https://cdn.example/a.png',
        openMedia: openMedia ?? (async () => ({ contentLength: PNG.length, body: (async function* () { yield PNG; })(), close: () => undefined })),
        loginRevoked: extra.loginRevoked,
      }),
    } : {}),
  };
  const outcome = handleXAdsToolkitCall({ userId: 'u1', authMethod: 'api_key' as any }, { toolName: 'x_ads_write', args }, deps as unknown as XAdsToolkitGatewayDeps)
    .then((result: any) => ({ result, error: undefined as any }), (error: any) => ({ result: undefined as any, error }));
  return { deps, outcome };
}

const savedFlag = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
const originalFetch = global.fetch;
beforeEach(() => {
  process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true';
  jest.spyOn(onboarding, 'assertZomaWriteReady').mockResolvedValue(undefined as any);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  global.fetch = originalFetch;
  if (savedFlag === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED; else process.env.ZOMA_X_ADS_MEDIA_ENABLED = savedFlag;
});

const CASES: Array<[string, Step, any]> = [
  ['re-check: library lookup', 'lookup', RECHECK],
  ['re-check: status check', 'status', RECHECK],
  ['re-check: adding to the library', 'add', RECHECK],
  ['re-check: read-back', 'readBack', RECHECK],
  ['upload: owner lookup', 'owners', UPLOAD],
  ['upload: initialize', 'init', UPLOAD],
  ['upload: append', 'append', UPLOAD],
  ['upload: finalize', 'finalize', UPLOAD],
  ['upload: status check', 'status', UPLOAD],
  ['upload: library lookup', 'lookup', UPLOAD],
  ['upload: adding to the library', 'add', UPLOAD],
];

describe('ENG-3503 a revoked X login during MEDIA UPLOAD', () => {
  it.each(CASES)('%s: asks for a reconnect, marks the connection, checks the login once', async (_n, step, args) => {
    const steps = fakeX(step, 401, 401);
    const { deps, outcome } = run(args);
    const { error } = await outcome;
    expect(error).toBeInstanceOf(AccessError);
    expect(error.message).toBe(RECONNECT);
    expect(deps.markNeedsReconnect).toHaveBeenCalledTimes(1);
    expect(deps.markNeedsReconnect).toHaveBeenCalledWith('u1', account);
    expect(steps).toContain(step);
    expect(steps.filter((s) => s === 'loginCheck')).toHaveLength(1);
  });
});

describe('ENG-3503 a 401 on a healthy login keeps the media_key guidance', () => {
  it.each(CASES.filter(([, step, args]) => step === 'lookup' || step === 'status' || (step === 'readBack' && args === RECHECK)))('%s: returns the key and how to re-check', async (_n, step, args) => {
    fakeX(step, 401, 200);
    const { deps, outcome } = run(args);
    const { result } = await outcome;
    expect(result).toMatchObject(step === 'readBack' ? { media_key: KEY, verification: 'UNCONFIRMED' } : { media_key: KEY, status: 'NEEDS_RECHECK' });
    expect(result.next_step).toContain(`media_key "${KEY}"`);
    expect(deps.markNeedsReconnect).not.toHaveBeenCalled();
  });

  it('adding to the library: the refusal still names the key and says nothing needs uploading again', async () => {
    fakeX('add', 401, 200);
    const { deps, outcome } = run(RECHECK);
    const { error } = await outcome;
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toMatch(/Nothing needs uploading again; re-check later with .*media_key "3_150"/);
    expect(deps.markNeedsReconnect).not.toHaveBeenCalled();
  });
});

describe('ENG-3503 other failures never check or mark the login', () => {
  it.each([403, 408, 429, 500, 0].flatMap((status) => (['lookup', 'status', 'add'] as Step[]).map((step) => [status, step] as const)))('status %d at %s', async (status, step) => {
    const steps = fakeX(step, status, 401);
    const { deps, outcome } = run(RECHECK);
    const { result, error } = await outcome;
    if (status === 403 && step === 'status') expect(error.message).toMatch(/no longer has an upload for media_key 3_150/);
    else if ((status === 403 || status === 429) && step === 'add') expect(error.message).toMatch(/would not add it to the account media library/);
    else expect(result).toMatchObject(step === 'add' ? { verification: 'UNCONFIRMED' } : { status: 'NEEDS_RECHECK' });
    expect(steps).not.toContain('loginCheck');
    expect(deps.markNeedsReconnect).not.toHaveBeenCalled();
  });

  it('a 401 from the server hosting the customer\'s file is not an X login problem', async () => {
    const steps = fakeX('owners', 200, 401);
    const { deps, outcome } = run(UPLOAD, async () => { throw new Error('HTTP 401'); });
    expect((await outcome).error.message).toMatch(/Could not download that image \(HTTP 401\)/);
    expect(steps).not.toContain('loginCheck');
    expect(deps.markNeedsReconnect).not.toHaveBeenCalled();
  });
});
