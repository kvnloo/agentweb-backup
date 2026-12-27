/**
 * ENG-3231: the X Ads media tools (MEDIA UPLOAD, AD_POST CREATE) can be switched on for named Zoma users
 * (ZOMA_X_ADS_MEDIA_USER_IDS) while the server-wide ZOMA_X_ADS_MEDIA_ENABLED stays off, so they can be
 * tried on one account in production first. Nobody else sees any change.
 */
process.env.ZOMA_X_ADS_ENABLED = 'true';

import { xAdsMediaEnabledForUser, ZOMA_X_ADS_MEDIA_USERS } from '../mcp/zomaToolDefinitions';
import { assertXAdsToolkitCall, getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { handleXAdsToolkitCall } from '../mcp/xAdsToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { defaultXAdsWriteDeps, executeXAdsWrite, validateXAdsWriteShape } from '../mcp/xAdsToolkitWrites';
import { withUseWhen } from '../mcp/zomaUseWhen';
import { toolkitManifest } from '../routes/metaToolkit';

const MEDIA_ARGS = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' };
const NOW = 1_800_000_000_000;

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

describe('xAdsMediaEnabledForUser', () => {
  it('is off for everyone when neither the flag nor the list is set', () => {
    expect(xAdsMediaEnabledForUser('u1')).toBe(false);
    expect(xAdsMediaEnabledForUser(undefined)).toBe(false);
  });

  it('the server-wide flag turns it on for every user, including a missing id', () => {
    expect(xAdsMediaEnabledForUser('u1', { ZOMA_X_ADS_MEDIA_ENABLED: 'true' })).toBe(true);
    expect(xAdsMediaEnabledForUser(undefined, { ZOMA_X_ADS_MEDIA_ENABLED: 'true' })).toBe(true);
  });

  it('a listed user id gets it; nobody else does', () => {
    const env = { [ZOMA_X_ADS_MEDIA_USERS]: 'u-test' };
    expect(xAdsMediaEnabledForUser('u-test', env)).toBe(true);
    expect(xAdsMediaEnabledForUser('u-other', env)).toBe(false);
    expect(xAdsMediaEnabledForUser(undefined, env)).toBe(false);
  });

  it('matches whole ids only, and tolerates commas, spaces and newlines in the list', () => {
    const env = { [ZOMA_X_ADS_MEDIA_USERS]: ' u-a ,u-b\n u-c,, ' };
    expect(['u-a', 'u-b', 'u-c'].map((u) => xAdsMediaEnabledForUser(u, env))).toEqual([true, true, true]);
    expect(xAdsMediaEnabledForUser('u', env)).toBe(false);
    expect(xAdsMediaEnabledForUser('u-', env)).toBe(false);
    expect(xAdsMediaEnabledForUser('u-a,u-b', env)).toBe(false);
    expect(xAdsMediaEnabledForUser('', { [ZOMA_X_ADS_MEDIA_USERS]: ',' })).toBe(false);
  });

  it('only exact "true" is the server-wide switch; other values still fall back to the list', () => {
    expect(xAdsMediaEnabledForUser('u1', { ZOMA_X_ADS_MEDIA_ENABLED: 'yes' })).toBe(false);
    expect(xAdsMediaEnabledForUser('u1', { ZOMA_X_ADS_MEDIA_ENABLED: 'yes', [ZOMA_X_ADS_MEDIA_USERS]: 'u1' })).toBe(true);
  });
});

describe('the call gate follows the per-user value', () => {
  it('assertXAdsToolkitCall refuses media for an unlisted user and allows it for a listed one', () => {
    expect(() => assertXAdsToolkitCall('x_ads_write', MEDIA_ARGS, false)).toThrow(/not enabled for X Ads yet/);
    expect(() => assertXAdsToolkitCall('x_ads_write', MEDIA_ARGS, true)).not.toThrow();
    // The rest of X Ads does not depend on it.
    expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'PROMOTED_TWEET', action: 'CREATE' }, false)).not.toThrow();
  });

  const account = {
    platform: 'x_ads', account_id: 'acc1', account_name: 'Acme on X',
    config: { account_type: 'x_ads', ad_account_id: 'acc1', currency: 'USD', token_expires_at: 0, access_token: 'enc-t', access_token_secret: 'enc-s' },
  };
  const gatewayDeps = (executeWrite: any) => ({
    listAccounts: async () => [account as any],
    now: () => NOW,
    meter: async () => undefined,
    recordWrite: jest.fn() as any,
    accessError: (m: string) => new Error(m),
    decrypt: (c: string) => c.replace('enc-', ''),
    getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }) as any,
    executeWrite,
  });
  const call = (userId: string, deps: any) =>
    handleXAdsToolkitCall({ userId, authMethod: 'api_key' as any }, { toolName: 'x_ads_write', args: MEDIA_ARGS }, deps);

  it('the gateway: a listed user reaches the write; an unlisted user is refused before anything else runs', async () => {
    process.env[ZOMA_X_ADS_MEDIA_USERS] = 'u-test';

    const refused = jest.fn();
    const listAccounts = jest.fn(async () => [account as any]);
    await expect(call('u-other', { ...gatewayDeps(refused), listAccounts })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(listAccounts).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();

    const executeWrite = jest.fn(async () => ({ success: true, status: 'CONFIRMED' }));
    await call('u-test', gatewayDeps(executeWrite));
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect((executeWrite.mock.calls[0] as any[])[1]).toMatchObject({ entity_type: 'MEDIA', action: 'UPLOAD' });
  });

  it('the gateway: with the list empty and the flag off, nobody reaches the write (today\'s behaviour)', async () => {
    const executeWrite = jest.fn();
    await expect(call('u-test', gatewayDeps(executeWrite))).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(executeWrite).not.toHaveBeenCalled();
  });
});

describe('what each user is shown', () => {
  const xWrite = (tools: any[]) => tools.find((t) => t.name === 'x_ads_write');
  const MEDIA_WORDS = /MEDIA UPLOAD|AD_POST|upload an image or video/;

  it('x_ads_write for an unlisted user is exactly the no-media tool; for a listed user it carries the media actions', () => {
    const off = xWrite(toolkitManifest(false, false, false));
    expect(off.description).not.toMatch(MEDIA_WORDS);
    expect(off.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET']);

    const on = xWrite(toolkitManifest(false, false, true));
    expect(on.description).toMatch(/MEDIA UPLOAD/);
    expect(on.description).toContain('upload an image or video and make an X ad post from it');
    expect(on.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET', 'MEDIA', 'AD_POST']);
  });

  it('the unlisted tool set is identical to what the server advertised before this change (same names, same bytes)', () => {
    const a = JSON.stringify(toolkitManifest(false, false, false));
    delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    const b = JSON.stringify(toolkitManifest(false, false));
    expect(a).toBe(b);
    expect(JSON.stringify(getXAdsToolkitManifest(false))).toBe(JSON.stringify(getXAdsToolkitManifest()));
  });

  it('zoma_prepare_upload names X only for a user who has media on', () => {
    const prep = (tools: any[]) => tools.find((t) => t.name === 'zoma_prepare_upload').description as string;
    expect(prep(toolkitManifest(false, false, false))).not.toMatch(/x_ads_write/);
    expect(prep(toolkitManifest(false, false, true))).toMatch(/x_ads_write entity_type MEDIA/);
  });

  it('the use-when lead-in follows the per-user value, not the environment', () => {
    const tools = [{ name: 'x_ads_write', description: 'X.' }];
    expect(withUseWhen(tools, { xMedia: true })[0].description).toContain('upload an image or video');
    expect(withUseWhen(tools, { xMedia: false })[0].description).not.toMatch(/upload/);
    process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true';
    expect(withUseWhen(tools, { xMedia: false })[0].description).not.toMatch(/upload/);
    expect(withUseWhen(tools)[0].description).toContain('upload an image or video');
  });

  it('a signed-out tools/list (global flag only) never shows the per-user media tools', () => {
    process.env[ZOMA_X_ADS_MEDIA_USERS] = 'u-test';
    expect(xWrite(toolkitManifest(false)).description).not.toMatch(MEDIA_WORDS);
  });

  // The gateway check alone is not enough: the executor validates the shape again and used to fall back to the
  // global flag, so a listed user passed the gateway and was then refused as "not enabled".
  describe('the write executor itself', () => {
    const session: any = { accountId: 'acc1', credentials: {} };
    const reached = new Error('REACHED_READY_CHECK');
    const deps: any = { ...defaultXAdsWriteDeps, assertReady: async () => { throw reached; } };

    it('lets a listed user past validation while the global flag is off', async () => {
      process.env[ZOMA_X_ADS_MEDIA_USERS] = 'u-test';
      await expect(executeXAdsWrite('u-test', { ...MEDIA_ARGS }, session, 'USD', deps)).rejects.toBe(reached);
    });

    it('still refuses an unlisted user', async () => {
      process.env[ZOMA_X_ADS_MEDIA_USERS] = 'u-test';
      await expect(executeXAdsWrite('someone-else', { ...MEDIA_ARGS }, session, 'USD', deps)).rejects.toThrow(/not enabled/i);
    });

    it('validateXAdsWriteShape honours an explicit per-user value over the environment', () => {
      expect(() => validateXAdsWriteShape({ ...MEDIA_ARGS }, 'USD', true)).not.toThrow();
      expect(() => validateXAdsWriteShape({ ...MEDIA_ARGS }, 'USD', false)).toThrow(/not enabled/i);
    });
  });
});
