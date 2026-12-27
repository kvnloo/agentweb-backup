/**
 * ENG-3469 (ENG-2912.cd): contract tests for Zoma's X Ads toolkit seams.
 *
 *  - xAdsToolkitManifest: the advertised schema enums are the exported surface constants, the
 *    media-off manifest hides every media entity/action/property, and assertXAdsToolkitCall
 *    refuses anything outside the surface with a MetaToolkitRefusal;
 *  - xAdsToolkitGateway (handleXAdsToolkitCall): surface refusal before any lookup, account
 *    resolution errors, credential errors mapped to the injected access error, read/write
 *    dispatch with the resolved session, write metering only when a write reached X.
 * Mock-only: every X call, account lookup, decrypt and meter is a jest.fn; zero live network.
 * Not duplicated here: stats windows / executeXAdsRead (eng3142), the per-user media gate
 * (eng3231), annotations (eng3142, eng3359). aw_ key scope enforcement is not in these two
 * modules: it lives in metaToolkitGateway, upstream of handleXAdsToolkitCall.
 *
 * One source fix rides with these tests: an x_ads_write whose entity_type was an inherited object
 * key ("constructor", "__proto__", "toString") crashed assertXAdsToolkitCall with a TypeError
 * instead of the tool-level refusal. The surface lookup now reads own keys only.
 */
import {
  assertXAdsToolkitCall, getXAdsToolkitManifest, isXAdsToolkitTool, isXAdsToolkitWrite, xAdsWriteSurface,
  X_ADS_LINE_ITEM_OBJECTIVES, X_ADS_MEDIA_TYPES, X_ADS_METRIC_GROUPS, X_ADS_READ_ACTIONS, X_ADS_READ_TOOL,
  X_ADS_STATS_ENTITIES, X_ADS_TOOL_NAMES, X_ADS_WRITE_TOOL, X_ADS_WRITES,
} from '../mcp/xAdsToolkitManifest';
import { handleXAdsToolkitCall, type XAdsToolkitGatewayDeps } from '../mcp/xAdsToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { ZOMA_X_ADS_MEDIA_USERS } from '../mcp/zomaToolDefinitions';

const MEDIA_ONLY_PROPERTIES = ['media_type', 'media_url', 'media_key', 'as_user_id', 'text', 'media_keys', 'website_url', 'headline'];

const savedFlag = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
const savedUsers = process.env[ZOMA_X_ADS_MEDIA_USERS];
beforeEach(() => {
  delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
  delete process.env[ZOMA_X_ADS_MEDIA_USERS];
});
afterAll(() => {
  if (savedFlag === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED; else process.env.ZOMA_X_ADS_MEDIA_ENABLED = savedFlag;
  if (savedUsers === undefined) delete process.env[ZOMA_X_ADS_MEDIA_USERS]; else process.env[ZOMA_X_ADS_MEDIA_USERS] = savedUsers;
});

describe('ENG-3469 xAdsToolkitManifest', () => {
  it.each([[false], [true]])('media=%s: exactly the two tools, unique names, closed schemas whose required keys exist', (media) => {
    const tools = getXAdsToolkitManifest(media);
    expect(tools.map((t) => t.name)).toEqual([...X_ADS_TOOL_NAMES]);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of tools) {
      const schema: any = t.inputSchema;
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      for (const key of schema.required) expect(schema.properties).toHaveProperty(key);
      for (const prop of Object.values<any>(schema.properties)) {
        expect(typeof prop.type).toBe('string');
        expect(prop.description.length).toBeGreaterThan(0);
      }
    }
  });

  it('x_ads_read advertises exactly the exported read surface', () => {
    const props: any = (getXAdsToolkitManifest(false)[0].inputSchema as any).properties;
    expect(getXAdsToolkitManifest(false)[0].inputSchema.required).toEqual(['action']);
    expect(props.action.enum).toEqual([...X_ADS_READ_ACTIONS]);
    expect(props.entity.enum).toEqual([...X_ADS_STATS_ENTITIES]);
    expect(props.metric_groups.items.enum).toEqual([...X_ADS_METRIC_GROUPS]);
    expect(props.granularity.enum).toEqual(['DAY', 'TOTAL']);
  });

  it('media off: the write tool hides MEDIA / AD_POST, the UPLOAD action and every media-only property', () => {
    const write: any = getXAdsToolkitManifest(false)[1];
    const props = write.inputSchema.properties;
    expect(write.inputSchema.required).toEqual(['entity_type', 'action']);
    expect(props.entity_type.enum).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET']);
    expect(props.action.enum).toEqual(['CREATE', 'UPDATE', 'PAUSE', 'ACTIVATE']);
    expect(props.objective.enum).toEqual([...X_ADS_LINE_ITEM_OBJECTIVES]);
    for (const key of MEDIA_ONLY_PROPERTIES) expect(props).not.toHaveProperty(key);
    expect(write.description).not.toMatch(/MEDIA UPLOAD|AD_POST/);
  });

  it('media on: the write tool adds MEDIA / AD_POST, UPLOAD and the media properties', () => {
    const write: any = getXAdsToolkitManifest(true)[1];
    const props = write.inputSchema.properties;
    expect(props.entity_type.enum).toEqual(Object.keys(X_ADS_WRITES));
    expect(props.action.enum).toEqual(['CREATE', 'UPDATE', 'PAUSE', 'ACTIVATE', 'UPLOAD']);
    expect(new Set(props.action.enum).size).toBe(props.action.enum.length);
    for (const key of MEDIA_ONLY_PROPERTIES) expect(props).toHaveProperty(key);
    expect(props.media_type.enum).toEqual([...X_ADS_MEDIA_TYPES]);
    expect(write.description).toMatch(/MEDIA UPLOAD/);
  });

  it('building the media-off manifest or surface never mutates the full surface or a later media-on manifest', () => {
    const before = JSON.stringify(X_ADS_WRITES);
    expect(Object.keys(xAdsWriteSurface(false))).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET']);
    getXAdsToolkitManifest(false);
    expect(JSON.stringify(X_ADS_WRITES)).toBe(before);
    expect(xAdsWriteSurface(true)).toBe(X_ADS_WRITES);
    expect((getXAdsToolkitManifest(true)[1] as any).inputSchema.properties).toHaveProperty('media_url');
  });

  it('tool-name predicates: only the two names are X tools and only x_ads_write is a write', () => {
    expect(isXAdsToolkitTool(X_ADS_READ_TOOL)).toBe(true);
    expect(isXAdsToolkitTool(X_ADS_WRITE_TOOL)).toBe(true);
    for (const name of ['', 'X_ADS_READ', 'x_ads_read ', 'meta_ads_read', 'linkedin_ads_write']) expect(isXAdsToolkitTool(name)).toBe(false);
    expect(isXAdsToolkitWrite(X_ADS_WRITE_TOOL)).toBe(true);
    expect(isXAdsToolkitWrite(X_ADS_READ_TOOL)).toBe(false);
  });

  it('assertXAdsToolkitCall accepts every advertised read action and every entity/action pair of the surface', () => {
    for (const action of X_ADS_READ_ACTIONS) expect(() => assertXAdsToolkitCall(X_ADS_READ_TOOL, { action }, false)).not.toThrow();
    for (const [entity_type, actions] of Object.entries(X_ADS_WRITES)) {
      for (const action of actions) expect(() => assertXAdsToolkitCall(X_ADS_WRITE_TOOL, { entity_type, action }, true)).not.toThrow();
    }
  });

  it.each<[string, string, any, RegExp]>([
    ['unknown tool', 'x_ads_delete', { action: 'LIST_ACCOUNTS' }, /not part of the X Ads toolkit/],
    ['read: unknown action', X_ADS_READ_TOOL, { action: 'DELETE_CAMPAIGN' }, /x_ads_read action must be one of LIST_ACCOUNTS/],
    ['read: lower-case action', X_ADS_READ_TOOL, { action: 'list_accounts' }, /x_ads_read action must be one of/],
    ['read: no args', X_ADS_READ_TOOL, undefined, /x_ads_read action must be one of/],
    ['write: unknown entity', X_ADS_WRITE_TOOL, { entity_type: 'ACCOUNT', action: 'CREATE' }, /ACCOUNT CREATE is not part of the X Ads toolkit surface/],
    ['write: action the entity does not take', X_ADS_WRITE_TOOL, { entity_type: 'PROMOTED_TWEET', action: 'PAUSE' }, /PROMOTED_TWEET PAUSE is not part of the X Ads toolkit surface/],
    ['write: delete is never offered', X_ADS_WRITE_TOOL, { entity_type: 'CAMPAIGN', action: 'DELETE' }, /CAMPAIGN DELETE is not part of the X Ads toolkit surface/],
    ['write: inherited object key "constructor" as entity', X_ADS_WRITE_TOOL, { entity_type: 'constructor', action: 'name' }, /constructor name is not part of the X Ads toolkit surface/],
    ['write: inherited object key "__proto__" as entity', X_ADS_WRITE_TOOL, { entity_type: '__proto__', action: 'CREATE' }, /__proto__ CREATE is not part of the X Ads toolkit surface/],
    ['write: inherited object key "toString" as entity', X_ADS_WRITE_TOOL, { entity_type: 'toString', action: 'call' }, /toString call is not part of the X Ads toolkit surface/],
    ['write: no args', X_ADS_WRITE_TOOL, undefined, /is not part of the X Ads toolkit surface/],
    ['write: media while the flag is off', X_ADS_WRITE_TOOL, { entity_type: 'AD_POST', action: 'CREATE' }, /AD_POST CREATE is not enabled for X Ads yet/],
  ])('assertXAdsToolkitCall refuses %s', (_name, tool, args, message) => {
    let thrown: unknown;
    try { assertXAdsToolkitCall(tool, args, false); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(MetaToolkitRefusal);
    expect((thrown as Error).message).toMatch(message);
  });
});

describe('ENG-3469 handleXAdsToolkitCall', () => {
  const NOW = 1_800_000_000_000;
  const xAccount = (id = 'acc1', over: Record<string, unknown> = {}) => ({
    platform: 'x_ads', account_id: id, account_name: 'Acme on X',
    config: { account_type: 'x_ads', ad_account_id: id, currency: 'EUR', access_token: 'enc-TOKEN', access_token_secret: 'enc-SECRET', ...over },
  });
  const metaAccount = { platform: 'meta', account_id: 'act_9', config: { account_type: 'ad_account', ad_account_id: '9', access_token: 'm' } };
  class AccessError extends Error {}

  type MockedDeps = XAdsToolkitGatewayDeps & Record<'listAccounts' | 'meter' | 'recordWrite' | 'getAppCredentials' | 'decrypt' | 'executeRead' | 'executeWrite', jest.Mock>;
  const makeDeps = (accounts: any[] = [xAccount()], over: Partial<XAdsToolkitGatewayDeps> = {}): MockedDeps => {
    const deps: any = {
      listAccounts: jest.fn(async () => accounts),
      now: () => NOW,
      meter: jest.fn(async () => undefined),
      recordWrite: jest.fn(async () => undefined),
      accessError: (message: string) => new AccessError(message),
      getAppCredentials: jest.fn(async () => ({ consumerKey: 'ck', consumerSecret: 'cs' })),
      decrypt: jest.fn((ciphertext: string) => ciphertext.replace('enc-', '')),
      executeRead: jest.fn(async () => ({ success: true, data: [] })),
      executeWrite: jest.fn(async () => ({ success: true, status: 'PREVIEW', preview_token: 'p1' })),
      ...over,
    };
    return deps;
  };
  const caller = { userId: 'u1', authMethod: 'api_key' as any, apiKeyId: 'key-1', clientId: 'client-1' };
  const read = (args: any, deps: XAdsToolkitGatewayDeps) => handleXAdsToolkitCall(caller, { toolName: X_ADS_READ_TOOL, args }, deps);
  const write = (args: any, deps: XAdsToolkitGatewayDeps) =>
    handleXAdsToolkitCall(caller, { toolName: X_ADS_WRITE_TOOL, args, sessionId: 'sess-1', userAgent: 'jest' }, deps);
  const untouched = (deps: MockedDeps) => {
    expect(deps.getAppCredentials).not.toHaveBeenCalled();
    expect(deps.executeRead).not.toHaveBeenCalled();
    expect(deps.executeWrite).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
  };

  it.each<[string, string, any]>([
    ['a tool outside the toolkit', 'x_ads_delete', { action: 'LIST_ACCOUNTS' }],
    ['an unknown read action', X_ADS_READ_TOOL, { action: 'DROP' }],
    ['a read with no args', X_ADS_READ_TOOL, undefined],
    ['an unknown write', X_ADS_WRITE_TOOL, { entity_type: 'CAMPAIGN', action: 'DELETE' }],
    ['a media write for a user without the media flag', X_ADS_WRITE_TOOL, { entity_type: 'MEDIA', action: 'UPLOAD' }],
    ['a write whose entity is an inherited object key', X_ADS_WRITE_TOOL, { entity_type: 'constructor', action: 'CREATE' }],
  ])('refuses %s before any account lookup, credential read, X call or meter', async (_name, toolName, args) => {
    const deps = makeDeps();
    await expect(handleXAdsToolkitCall(caller, { toolName, args }, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(deps.decrypt).not.toHaveBeenCalled();
    untouched(deps);
  });

  it('a read runs on the single usable X account with a decrypted session, is metered once and is never a write event', async () => {
    const deps = makeDeps([metaAccount, xAccount()]);
    const original = { action: 'LIST_CAMPAIGNS', campaign_ids: ['c1'] };
    const result = await read(original, deps);

    expect(result).toEqual({ success: true, data: [] });
    expect(deps.listAccounts).toHaveBeenCalledWith('u1');
    expect(deps.executeRead).toHaveBeenCalledTimes(1);
    const [args, session] = deps.executeRead.mock.calls[0] as unknown as [any, any];
    expect(args).toEqual(original);
    expect(args).not.toBe(original);
    expect(session).toEqual({ accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 'TOKEN', tokenSecret: 'SECRET' }, connectedAccountIds: ['acc1'] });
    expect(deps.executeWrite).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(deps.meter).toHaveBeenCalledWith(result);
  });

  it('a requested account_id is matched case-insensitively among several connections', async () => {
    const deps = makeDeps([xAccount('acc1'), xAccount('acc2')]);
    await read({ action: 'LIST_CAMPAIGNS', account_id: ' ACC2 ' }, deps);
    expect((deps.executeRead.mock.calls[0] as unknown as [any, any])[1].accountId).toBe('acc2');
  });

  it('several usable accounts and no account_id is a tool refusal that names the argument', async () => {
    const deps = makeDeps([xAccount('acc1'), xAccount('acc2')]);
    const error = await read({ action: 'LIST_CAMPAIGNS' }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toContain('account_id');
    expect(deps.decrypt).not.toHaveBeenCalled();
    untouched(deps);
  });

  it('an account_id that is not connected is a tool refusal listing the connected ids (or none)', async () => {
    const deps = makeDeps([xAccount('acc1'), xAccount('acc2'), metaAccount]);
    const error = await read({ action: 'LIST_CAMPAIGNS', account_id: 'Other9' }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toBe("X Ads account other9 isn't connected; connected: acc1, acc2.");
    untouched(deps);

    const none = makeDeps([metaAccount]);
    const noneError = await read({ action: 'LIST_CAMPAIGNS', account_id: 'other9' }, none).catch((e) => e);
    expect(noneError).toBeInstanceOf(MetaToolkitRefusal);
    expect(noneError.message).toBe("X Ads account other9 isn't connected; connected: none.");
  });

  it('no usable connection is the injected access error, not a tool refusal', async () => {
    const empty = makeDeps([metaAccount]);
    const noAccount = await read({ action: 'LIST_CAMPAIGNS' }, empty).catch((e) => e);
    expect(noAccount).toBeInstanceOf(AccessError);
    expect(noAccount.message).toMatch(/No usable X Ads account is connected/);
    untouched(empty);

    const stale = makeDeps([xAccount('acc1', { needs_reconnect: true })]);
    const reconnect = await read({ action: 'LIST_CAMPAIGNS', account_id: 'acc1' }, stale).catch((e) => e);
    expect(reconnect).toBeInstanceOf(AccessError);
    expect(reconnect.message).toMatch(/Reconnect X Ads/);
    expect(stale.decrypt).not.toHaveBeenCalled();
    untouched(stale);
  });

  it('an unreadable stored token is the access error and nothing downstream runs', async () => {
    const deps = makeDeps([xAccount()], { decrypt: jest.fn(() => { throw new Error('bad ciphertext enc-TOKEN'); }) });
    const error = await read({ action: 'LIST_CAMPAIGNS' }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(AccessError);
    expect(error.message).toBe('The X Ads connection could not be read. Reconnect X Ads.');
    expect(error.message).not.toContain('enc-TOKEN');
    untouched(deps);
  });

  it('a write preview is dispatched to the writer with the account currency and paywall hook, and is not a write event', async () => {
    const assertPublishAllowed = jest.fn(async () => undefined);
    const deps = makeDeps([xAccount()], { assertPublishAllowed });
    const args = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' };
    const result = await write(args, deps);

    expect(result).toEqual({ success: true, status: 'PREVIEW', preview_token: 'p1' });
    expect(deps.executeRead).not.toHaveBeenCalled();
    expect(deps.executeWrite).toHaveBeenCalledTimes(1);
    const [userId, sentArgs, session, currency, extra] = deps.executeWrite.mock.calls[0] as unknown as [string, any, any, string, any];
    expect(userId).toBe('u1');
    expect(sentArgs).toEqual(args);
    expect(session.accountId).toBe('acc1');
    expect(currency).toBe('EUR');
    expect(extra.assertPublishAllowed).toBe(assertPublishAllowed);
    expect(assertPublishAllowed).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(deps.meter).toHaveBeenCalledTimes(1);
  });

  it('a connection without a stored currency writes in USD', async () => {
    const deps = makeDeps([xAccount('acc1', { currency: undefined })]);
    await write({ entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' }, deps);
    expect((deps.executeWrite.mock.calls[0] as unknown as any[])[3]).toBe('USD');
  });

  it('a write with a read-back verdict is recorded once as an x_ads write with the caller identity', async () => {
    const executed = { success: true, status: 'EXECUTED', verification: 'CONFIRMED', id: 'c1' };
    const deps = makeDeps([xAccount()], { executeWrite: jest.fn(async () => executed) });
    const result = await write({ entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1', confirm: true, preview_token: 'p1' }, deps);

    expect(result).toBe(executed);
    expect(result.metering).toBeUndefined();
    expect(deps.recordWrite).toHaveBeenCalledTimes(1);
    expect(deps.recordWrite).toHaveBeenCalledWith({
      product: 'zoma', userId: 'u1', toolName: X_ADS_WRITE_TOOL, authMethod: 'api_key', apiKeyId: 'key-1', clientId: 'client-1',
      sessionId: 'sess-1', userAgent: 'jest', platform: 'x_ads', entityType: 'CAMPAIGN', action: 'PAUSE', verification: 'CONFIRMED', objectId: 'c1',
    });
    expect(deps.meter).toHaveBeenCalledWith(executed);
  });

  it('a failed write-metering call is surfaced on the result, not thrown, and the call is still metered', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const deps = makeDeps([xAccount()], {
        executeWrite: jest.fn(async () => ({ success: true, verification: 'MISMATCH', id: null })),
        recordWrite: jest.fn(async () => { throw new Error('ddb down'); }) as any,
      });
      const result = await write({ entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'l1', confirm: true, preview_token: 'p1' }, deps);
      expect(result.verification).toBe('MISMATCH');
      expect(result.metering).toBe('failed: this write executed but was not recorded in usage');
      expect((deps.recordWrite as jest.Mock).mock.calls[0][0]).toMatchObject({ entityType: 'LINE_ITEM', action: 'ACTIVATE', verification: 'MISMATCH', objectId: undefined });
      expect(deps.meter).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('an executor failure propagates and is neither metered nor recorded as a write', async () => {
    const boom = new Error('X 503');
    const readDeps = makeDeps([xAccount()], { executeRead: jest.fn(async () => { throw boom; }) as any });
    await expect(read({ action: 'LIST_CAMPAIGNS' }, readDeps)).rejects.toBe(boom);
    expect(readDeps.meter).not.toHaveBeenCalled();

    const writeDeps = makeDeps([xAccount()], { executeWrite: jest.fn(async () => { throw boom; }) });
    await expect(write({ entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' }, writeDeps)).rejects.toBe(boom);
    expect(writeDeps.recordWrite).not.toHaveBeenCalled();
    expect(writeDeps.meter).not.toHaveBeenCalled();
  });
});
