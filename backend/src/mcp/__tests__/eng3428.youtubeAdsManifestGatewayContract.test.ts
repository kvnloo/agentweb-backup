/**
 * ENG-3428 (ENG-2912.bb) — contract tests for the Zoma YouTube Ads toolkit manifest and gateway branch.
 *
 * The write flow itself (preview, confirm, read-back) is covered in __tests__/zomaYouTubeAdsWrite.test.ts and the read
 * queries in __tests__/zomaYouTubeAdsRead.test.ts. This file pins what those leave open:
 *   - the manifest as a schema contract (names, required arguments, closed schemas, read/write annotations);
 *   - handleYouTubeAdsToolkitCall against injected dependencies only: dispatch, account resolution, the order of the
 *     surface check, and what a metering failure may and may not do to a result;
 *   - no refusal or access error carries the connection's tokens.
 * Offline: every dependency is injected or mocked; nothing reaches Google, AWS or the network.
 */
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../../services/googleAdsService', () => ({
  googleAdsService: { getAccountCredentials: jest.fn(), search: jest.fn(), batchMutate: jest.fn(), queryReporting: jest.fn() },
}));

import { googleAdsService } from '../../services/googleAdsService';
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { getToolkitToolAnnotations } from '../toolkitToolAnnotations';
import { handleYouTubeAdsToolkitCall, type YouTubeAdsToolkitGatewayDeps } from '../youtubeAdsToolkitGateway';
import {
  assertYouTubeAdsToolkitCall, getYouTubeAdsToolkitManifest, isYouTubeAdsToolkitTool, isYouTubeAdsToolkitWrite,
  YOUTUBE_ADS_READ_TOOL, YOUTUBE_ADS_WRITE_TOOL,
} from '../youtubeAdsToolkitManifest';

const NOW = Date.parse('2026-12-09T00:00:00Z');
const CID = '1234567890';
const OTHER_CID = '5550001111';
const REFRESH = 'refresh-token-SECRET-1';
const ACCESS = 'access-token-SECRET-2';
const mockedGoogle = googleAdsService as unknown as Record<string, jest.Mock>;

const account = (customerId: string = CID, config: Record<string, unknown> = {}) => ({
  platform: 'google_ads', account_id: customerId, account_name: 'Acme',
  config: { customer_id: customerId, login_customer_id: customerId, refresh_token: REFRESH, access_token: ACCESS, currency: 'USD', ...config },
}) as any;

class AccessError extends Error {}

function makeDeps(accounts: any[], over: Partial<YouTubeAdsToolkitGatewayDeps> = {}) {
  const deps = {
    listAccounts: jest.fn().mockResolvedValue(accounts),
    now: () => NOW,
    meter: jest.fn().mockResolvedValue(true),
    executeRead: jest.fn().mockResolvedValue({ success: true, campaigns: [] }),
    executeWrite: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: `customers/${CID}/campaigns/300` }),
    recordWrite: jest.fn().mockResolvedValue(true),
    accessError: (message: string) => new AccessError(message),
    ...over,
  };
  return deps as typeof deps & YouTubeAdsToolkitGatewayDeps;
}

const READ = { entity_type: 'CAMPAIGN', action: 'LIST' };
const WRITE = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: `customers/${CID}/campaigns/300`, status: 'PAUSED' };
const caller = { userId: 'u1', authMethod: 'api_key' as const, apiKeyId: 'key-1' };

let errorSpy: jest.SpyInstance;
beforeEach(() => { errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => {
  errorSpy.mockRestore();
  jest.clearAllMocks();
});
afterAll(() => {
  // Nothing in this file may have reached the Google service.
  for (const fn of Object.values(mockedGoogle)) expect(fn).not.toHaveBeenCalled();
});

describe('manifest: names, schemas and annotations', () => {
  const read = getYouTubeAdsToolkitManifest(false) as any[];
  const full = getYouTubeAdsToolkitManifest(true) as any[];

  it('offers the read tool alone in read mode and read + write in full mode, with no duplicate names', () => {
    expect(read.map((t) => t.name)).toEqual([YOUTUBE_ADS_READ_TOOL]);
    expect(full.map((t) => t.name)).toEqual([YOUTUBE_ADS_READ_TOOL, YOUTUBE_ADS_WRITE_TOOL]);
    expect(new Set(full.map((t) => t.name)).size).toBe(full.length);
  });

  it('every tool has a closed object schema whose required arguments are all declared', () => {
    for (const tool of full) {
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.inputSchema.required).toEqual(['customer_id', 'entity_type', 'action']);
      for (const name of tool.inputSchema.required) expect(tool.inputSchema.properties).toHaveProperty(name);
      for (const [name, prop] of Object.entries<any>(tool.inputSchema.properties)) {
        expect([name, typeof prop.type]).toEqual([name, 'string']);
        expect([name, typeof prop.description]).toEqual([name, 'string']);
      }
    }
  });

  it('the read schema takes no argument that changes anything; only the write schema takes confirm and preview_token', () => {
    const readProps = Object.keys(read[0].inputSchema.properties);
    for (const arg of ['confirm', 'preview_token', 'status', 'amount', 'name', 'final_url']) expect(readProps).not.toContain(arg);
    const writeProps = Object.keys(full[1].inputSchema.properties);
    expect(writeProps).toEqual(expect.arrayContaining(['confirm', 'preview_token', 'status', 'amount']));
  });

  it('no schema exposes the internal overrides', () => {
    for (const tool of full) {
      for (const arg of ['client_id', 'override_tracking_check', 'tracking_override_token']) {
        expect(Object.keys(tool.inputSchema.properties)).not.toContain(arg);
      }
    }
  });

  it('every entity and action the read schema lists is accepted by the surface check, and nothing else is', () => {
    const { entity_type: entity, action } = read[0].inputSchema.properties;
    expect(entity.enum).toEqual(['CAMPAIGN', 'AD_GROUP', 'AD']);
    expect(action.enum).toEqual(['LIST', 'REPORT', 'DIAGNOSE']);
    for (const e of entity.enum) expect(() => assertYouTubeAdsToolkitCall(YOUTUBE_ADS_READ_TOOL, { entity_type: e, action: 'LIST' })).not.toThrow();
    expect(() => assertYouTubeAdsToolkitCall(YOUTUBE_ADS_READ_TOOL, { entity_type: 'AD', action: 'REPORT' })).toThrow(MetaToolkitRefusal);
  });

  it('annotates the read tool read-only and the write tool not read-only', () => {
    expect(getToolkitToolAnnotations(YOUTUBE_ADS_READ_TOOL)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(getToolkitToolAnnotations(YOUTUBE_ADS_WRITE_TOOL).readOnlyHint).toBe(false);
  });

  it('classifies names exactly: no prefix, case or whitespace variant is a YouTube tool', () => {
    expect(isYouTubeAdsToolkitTool(YOUTUBE_ADS_READ_TOOL)).toBe(true);
    expect(isYouTubeAdsToolkitWrite(YOUTUBE_ADS_WRITE_TOOL)).toBe(true);
    expect(isYouTubeAdsToolkitWrite(YOUTUBE_ADS_READ_TOOL)).toBe(false);
    for (const name of ['', 'youtube_ads', 'YOUTUBE_ADS_READ', 'youtube_ads_read ', 'youtube_ads_delete', 'google_ads_read', 'constructor']) {
      expect([name, isYouTubeAdsToolkitTool(name)]).toEqual([name, false]);
    }
  });
});

describe('gateway: dispatch to the injected executor', () => {
  it('a read goes to executeRead with the resolved customer and is metered once with its result', async () => {
    const deps = makeDeps([account()]);
    const result = await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args: { ...READ, customer_id: CID } }, deps);
    expect(result).toEqual({ success: true, campaigns: [] });
    expect(deps.executeRead).toHaveBeenCalledTimes(1);
    expect(deps.executeRead).toHaveBeenCalledWith('u1', { ...READ, customer_id: CID });
    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(deps.meter).toHaveBeenCalledWith(result);
    expect(deps.executeWrite).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
  });

  it('a write goes to executeWrite with the account currency, and never to the read executor', async () => {
    const deps = makeDeps([account(CID, { currency: 'JPY' })]);
    await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID }, sessionId: 's1', userAgent: 'ua' }, deps);
    expect(deps.executeWrite).toHaveBeenCalledWith('u1', { ...WRITE, customer_id: CID }, 'JPY');
    expect(deps.executeRead).not.toHaveBeenCalled();
    expect(deps.recordWrite).toHaveBeenCalledWith(expect.objectContaining({
      product: 'zoma', userId: 'u1', toolName: YOUTUBE_ADS_WRITE_TOOL, authMethod: 'api_key', apiKeyId: 'key-1', sessionId: 's1', userAgent: 'ua',
      platform: 'google_ads', entityType: 'CAMPAIGN', action: 'UPDATE', verification: 'CONFIRMED',
    }));
  });

  it('without customer_id the single usable connection is used', async () => {
    const deps = makeDeps([account()]);
    await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args: { ...READ } }, deps);
    expect(deps.executeRead).toHaveBeenCalledWith('u1', { ...READ, customer_id: CID });
  });

  it('does not modify the caller\'s argument object', async () => {
    const args = Object.freeze({ ...READ });
    const deps = makeDeps([account()]);
    await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args }, deps);
    expect(args).toEqual(READ);
  });

  it('an unrecorded caller auth method is recorded as unknown, not guessed', async () => {
    const deps = makeDeps([account()]);
    await handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(deps.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ authMethod: 'unknown' }));
  });
});

describe('gateway: account resolution fails closed', () => {
  const expectNothingRan = (deps: ReturnType<typeof makeDeps>) => {
    expect(deps.executeRead).not.toHaveBeenCalled();
    expect(deps.executeWrite).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
  };

  it.each([YOUTUBE_ADS_READ_TOOL, YOUTUBE_ADS_WRITE_TOOL])('%s: a customer the caller is not connected to gets the access error', async (toolName) => {
    const deps = makeDeps([account()]);
    const args = { ...(toolName === YOUTUBE_ADS_READ_TOOL ? READ : WRITE), customer_id: OTHER_CID };
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName, args }, deps)).rejects.toBeInstanceOf(AccessError);
    expectNothingRan(deps);
  });

  it('no connection at all gets the access error', async () => {
    const deps = makeDeps([]);
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args: { ...READ } }, deps)).rejects.toBeInstanceOf(AccessError);
    expectNothingRan(deps);
  });

  it('a connection of another platform is not a Google Ads connection', async () => {
    const deps = makeDeps([{ ...account(), platform: 'meta_ads' }]);
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args: { ...READ, customer_id: CID } }, deps)).rejects.toBeInstanceOf(AccessError);
    expectNothingRan(deps);
  });

  it('several usable connections and no customer_id is a refusal that asks for customer_id, not a guess', async () => {
    const deps = makeDeps([account(CID), account(OTHER_CID)]);
    const call = handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE } }, deps);
    await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(call).rejects.toThrow(/customer_id/);
    expectNothingRan(deps);
  });

  it('no refusal or access error carries the connection tokens', async () => {
    const attempts: Array<[any[], string, any]> = [
      [[account()], YOUTUBE_ADS_READ_TOOL, { ...READ, customer_id: OTHER_CID }],
      [[], YOUTUBE_ADS_READ_TOOL, { ...READ }],
      [[account(CID), account(OTHER_CID)], YOUTUBE_ADS_WRITE_TOOL, { ...WRITE }],
      [[account()], YOUTUBE_ADS_READ_TOOL, { ...READ, customer_id: CID, query: REFRESH }],
      [[account()], YOUTUBE_ADS_WRITE_TOOL, { ...WRITE, customer_id: CID, client_id: ACCESS }],
    ];
    for (const [accounts, toolName, args] of attempts) {
      const error: any = await handleYouTubeAdsToolkitCall(caller, { toolName, args }, makeDeps(accounts)).catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      const text = `${error.message} ${JSON.stringify(error)}`;
      expect(text).not.toContain(REFRESH);
      expect(text).not.toContain(ACCESS);
    }
  });
});

describe('gateway: the surface check runs before any lookup', () => {
  const refusedBeforeLookup = async (toolName: string, args: any) => {
    const deps = makeDeps([account()]);
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName, args }, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(deps.executeRead).not.toHaveBeenCalled();
    expect(deps.executeWrite).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
  };

  it.each(['youtube_ads_delete', 'google_ads_write', 'YOUTUBE_ADS_READ', '', 'toString'])('unknown tool name %p', async (name) => {
    await refusedBeforeLookup(name, { ...READ, customer_id: CID });
  });

  it.each([
    ['no arguments', undefined],
    ['null arguments', null],
    ['entity_type missing', { customer_id: CID, action: 'LIST' }],
    ['action missing', { customer_id: CID, entity_type: 'CAMPAIGN' }],
    ['entity_type not a string', { customer_id: CID, entity_type: ['CAMPAIGN'], action: 'LIST' }],
    ['action not a string', { customer_id: CID, entity_type: 'CAMPAIGN', action: { $ne: null } }],
    ['unknown entity', { customer_id: CID, entity_type: 'KEYWORD', action: 'LIST' }],
    ['inherited entity name', { customer_id: CID, entity_type: 'constructor', action: 'LIST' }],
    ['lower-case action', { customer_id: CID, entity_type: 'CAMPAIGN', action: 'list' }],
    ['unknown argument', { ...READ, customer_id: CID, query: 'SELECT 1' }],
  ])('malformed read: %s', async (_label, args) => {
    await refusedBeforeLookup(YOUTUBE_ADS_READ_TOOL, args);
  });

  it.each([
    ['no arguments', undefined],
    ['entity_type not a string', { customer_id: CID, entity_type: 7, action: 'UPDATE' }],
    ['read action on the write tool', { customer_id: CID, entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['inherited entity name', { customer_id: CID, entity_type: '__proto__', action: 'UPDATE' }],
  ])('malformed write: %s', async (_label, args) => {
    await refusedBeforeLookup(YOUTUBE_ADS_WRITE_TOOL, args);
  });
});

describe('gateway: upstream failures and metering', () => {
  it('a read that throws is rethrown as it was and is not metered', async () => {
    const upstream = new MetaToolkitRefusal('Google Ads rejected the request.');
    const deps = makeDeps([account()], { executeRead: jest.fn().mockRejectedValue(upstream) as any });
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_READ_TOOL, args: { ...READ, customer_id: CID } }, deps)).rejects.toBe(upstream);
    expect(deps.meter).not.toHaveBeenCalled();
  });

  it('a write that throws is rethrown and recorded as a failed call, never as a write (ENG-3630)', async () => {
    const upstream = new Error('timeout');
    const deps = makeDeps([account()], { executeWrite: jest.fn().mockRejectedValue(upstream) });
    await expect(handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps)).rejects.toBe(upstream);
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect((deps.meter as jest.Mock).mock.calls).toEqual([[{ success: false, errorCode: undefined, code: undefined }]]);
  });

  it.each(['CONFIRMED', 'MISMATCH', 'UNCONFIRMED'])('a write with read-back verdict %s is recorded as executed with that verdict', async (verification) => {
    const deps = makeDeps([account()], { executeWrite: jest.fn().mockResolvedValue({ success: verification === 'CONFIRMED', verification }) });
    const result = await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(result.verification).toBe(verification);
    expect(deps.recordWrite).toHaveBeenCalledTimes(1);
    expect(deps.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ verification, objectId: undefined }));
  });

  it('a result without a verdict (preview, refusal in-band) is not recorded as an executed write but is still metered', async () => {
    const preview = { status: 'PREVIEW', success: false, preview_token: 'v1.1.x' };
    const deps = makeDeps([account()], { executeWrite: jest.fn().mockResolvedValue(preview) });
    await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(deps.meter).toHaveBeenCalledWith(preview);
  });

  it('a failing write record does not turn an executed write into an error: the result says metering failed', async () => {
    const deps = makeDeps([account()], { recordWrite: jest.fn().mockRejectedValue(new Error('ddb down')) as any });
    const result = await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(result.metering).toMatch(/^failed: this write executed/);
    expect(deps.meter).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['rejects', () => jest.fn().mockRejectedValue(new Error('usage down'))],
    ['throws synchronously', () => jest.fn(() => { throw new Error('usage down'); })],
  ])('a usage meter that %s does not turn an executed write into an error', async (_label, makeMeter) => {
    const deps = makeDeps([account()], { meter: makeMeter() as any });
    const result = await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(result.metering).toMatch(/^failed: this write executed/);
  });

  it('a write works without a write recorder', async () => {
    const deps = makeDeps([account()], { recordWrite: undefined });
    const result = await handleYouTubeAdsToolkitCall(caller, { toolName: YOUTUBE_ADS_WRITE_TOOL, args: { ...WRITE, customer_id: CID } }, deps);
    expect(result.verification).toBe('CONFIRMED');
    expect(result.metering).toBeUndefined();
    expect(deps.meter).toHaveBeenCalledTimes(1);
  });
});
