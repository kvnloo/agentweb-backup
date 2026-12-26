/**
 * ENG-3468 (child of ENG-2912): contract tests for linkedInAdsToolkitManifest.ts (tool definitions
 * and the call surface) and linkedInAdsToolkitGateway.ts (order of checks, account choice, session,
 * write record, metering).
 *
 * Mock-only: every dependency of the gateway is injected as a jest.fn; nothing reaches LinkedIn.
 * eng3359 pins one example per gateway outcome. This suite pins the whole surface table, the order
 * the gateway does things in, and the exact write record. The aw_ key scope check is one layer up,
 * in metaToolkitGateway, and is not repeated here.
 */
jest.mock('../../services/linkedInAdsService', () => ({}));
// The shared limiter starts a cleanup timer on import; every test here injects its own throttle.
jest.mock('../../middleware/rateLimiter', () => ({
  rateLimiter: {
    check: () => {
      throw new Error('shared rate limiter used: a test did not inject its throttle');
    },
  },
}));
jest.mock('../../services/linkedInAdsCredentials', () => {
  class LinkedInConnectionError extends Error {
    constructor(readonly kind: 'reconnect' | 'temporary', message: string) {
      super(message);
      this.name = 'LinkedInConnectionError';
    }
  }
  return { LinkedInConnectionError, getFreshLinkedInAdsToken: jest.fn() };
});

import {
  assertLinkedInAdsToolkitCall,
  getLinkedInAdsToolkitManifest,
  isLinkedInAdsToolkitTool,
  isLinkedInAdsToolkitWrite,
  LINKEDIN_ADS_READ_ACTIONS,
  LINKEDIN_ADS_READ_TOOL,
  LINKEDIN_ADS_TOOL_NAMES,
  LINKEDIN_ADS_WRITE_TOOL,
  LINKEDIN_ADS_WRITES,
} from '../linkedInAdsToolkitManifest';
import {
  handleLinkedInAdsToolkitCall,
  refuseLinkedInWriteWhenNotOffered,
  LINKEDIN_ADS_CALLS_PER_MINUTE,
  LINKEDIN_ADS_WRITES_PER_MINUTE,
  type LinkedInAdsToolkitGatewayDeps,
} from '../linkedInAdsToolkitGateway';
import { LINKEDIN_WRITES_NOT_AVAILABLE } from '../linkedInAdsCall';
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { LinkedInConnectionError } from '../../services/linkedInAdsCredentials';

type SchemaProperty = { type: string; enum?: string[]; items?: unknown };
type ToolSchema = { type: string; additionalProperties: boolean; required: string[]; properties: Record<string, SchemaProperty> };
const schemaOf = (tool: { inputSchema: unknown }): ToolSchema => tool.inputSchema as ToolSchema;
type Deps = LinkedInAdsToolkitGatewayDeps;
type Result = Record<string, unknown>;

const NOW = Date.parse('2026-12-18T00:00:00Z');
const ACCESS_SECRET = 'LI-ACCESS-SECRET';
const REFRESH_SECRET = 'LI-REFRESH-SECRET';
const FRESH_TOKEN = 'fresh-token-123';

const account = (id: string, config: Record<string, unknown> = {}, row: Record<string, unknown> = {}) => ({
  platform: 'linkedin_ads',
  account_id: id,
  account_name: `Acme ${id}`,
  config: {
    account_type: 'ad_account',
    currency: 'usd',
    access_token: ACCESS_SECRET,
    refresh_token: REFRESH_SECRET,
    token_expires_at: NOW + 86_400_000,
    scopes: ['r_ads', 'rw_ads'],
    ...config,
  },
  ...row,
});

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    return (error as Error).message;
  }
  throw new Error('expected a refusal, but the call was accepted');
};

describe('ENG-3468 LinkedIn Ads manifest', () => {
  const full = getLinkedInAdsToolkitManifest(true);
  const readOnly = getLinkedInAdsToolkitManifest(false);
  const byName = (name: string) => full.find((t) => t.name === name) as (typeof full)[number];

  it('advertises read and write in full mode and only read otherwise, with no duplicate names', () => {
    expect(full.map((t) => t.name)).toEqual([LINKEDIN_ADS_READ_TOOL, LINKEDIN_ADS_WRITE_TOOL]);
    expect(readOnly.map((t) => t.name)).toEqual([LINKEDIN_ADS_READ_TOOL]);
    expect(new Set(full.map((t) => t.name)).size).toBe(full.length);
    expect([...LINKEDIN_ADS_TOOL_NAMES]).toEqual(['linkedin_ads_read', 'linkedin_ads_write']);
  });

  it('the read tool is the same definition in both modes', () => {
    expect(readOnly[0]).toEqual(full[0]);
  });

  it('follows ZOMA_LINKEDIN_ADS_ENABLED when no mode is passed: only "true" lists the write tool', () => {
    const saved = process.env.ZOMA_LINKEDIN_ADS_ENABLED;
    try {
      for (const [value, names] of [
        ['true', [LINKEDIN_ADS_READ_TOOL, LINKEDIN_ADS_WRITE_TOOL]],
        ['read', [LINKEDIN_ADS_READ_TOOL]],
        ['TRUE', [LINKEDIN_ADS_READ_TOOL]],
        [undefined, [LINKEDIN_ADS_READ_TOOL]],
      ] as Array<[string | undefined, string[]]>) {
        if (value === undefined) delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
        else process.env.ZOMA_LINKEDIN_ADS_ENABLED = value;
        expect(getLinkedInAdsToolkitManifest().map((t) => t.name)).toEqual(names);
      }
    } finally {
      if (saved === undefined) delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
      else process.env.ZOMA_LINKEDIN_ADS_ENABLED = saved;
    }
  });

  it.each([[LINKEDIN_ADS_READ_TOOL], [LINKEDIN_ADS_WRITE_TOOL]])('%s: a closed object schema whose required keys exist', (name) => {
    const tool = byName(name);
    const schema = schemaOf(tool);
    expect(tool.description).toMatch(/^Use when the user /);
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).length).toBeGreaterThan(5);
    for (const key of schema.required) expect(schema.properties).toHaveProperty(key);
    for (const [key, prop] of Object.entries(schema.properties)) {
      expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(['string', 'number', 'integer', 'boolean', 'array', 'object']).toContain(prop.type);
      if (prop.enum) {
        expect(prop.enum.length).toBeGreaterThan(0);
        expect(new Set(prop.enum).size).toBe(prop.enum.length);
      }
      if (prop.type === 'array') expect(prop.items).toBeDefined();
    }
  });

  it('required keys: read needs action; write needs entity_type and action', () => {
    expect(schemaOf(byName(LINKEDIN_ADS_READ_TOOL)).required).toEqual(['action']);
    expect(schemaOf(byName(LINKEDIN_ADS_WRITE_TOOL)).required).toEqual(['entity_type', 'action']);
  });

  it('the advertised action and entity enums are exactly what the surface accepts', () => {
    const read = schemaOf(byName(LINKEDIN_ADS_READ_TOOL));
    const write = schemaOf(byName(LINKEDIN_ADS_WRITE_TOOL));
    expect([...(read.properties.action.enum ?? [])].sort()).toEqual([...LINKEDIN_ADS_READ_ACTIONS].sort());
    expect([...(write.properties.entity_type.enum ?? [])].sort()).toEqual(Object.keys(LINKEDIN_ADS_WRITES).sort());
    const writeActions = new Set(Object.values(LINKEDIN_ADS_WRITES).flat());
    expect([...(write.properties.action.enum ?? [])].sort()).toEqual([...writeActions].sort());
  });

  it('no read action is a write action, and the write surface has no delete', () => {
    const writeActions = new Set(Object.values(LINKEDIN_ADS_WRITES).flat());
    for (const action of LINKEDIN_ADS_READ_ACTIONS) expect(writeActions.has(action)).toBe(false);
    expect([...writeActions].filter((a) => /DELETE|REMOVE|ARCHIVE/.test(a))).toEqual([]);
  });

  it('the write tool has confirm and preview_token; the read tool has neither, and neither has a status argument', () => {
    const read = schemaOf(byName(LINKEDIN_ADS_READ_TOOL));
    const write = schemaOf(byName(LINKEDIN_ADS_WRITE_TOOL));
    expect(write.properties).toHaveProperty('confirm');
    expect(write.properties).toHaveProperty('preview_token');
    expect(read.properties).not.toHaveProperty('confirm');
    expect(read.properties).not.toHaveProperty('preview_token');
    expect(Object.keys(write.properties).filter((k) => k === 'status')).toEqual([]);
  });

  it('the write description keeps the preview-then-confirm rule and says creates are DRAFT', () => {
    const description = byName(LINKEDIN_ADS_WRITE_TOOL).description;
    expect(description).toMatch(/PREVIEW/);
    expect(description).toMatch(/confirm=true/);
    expect(description).toMatch(/preview_token/);
    expect(description).toMatch(/always created as DRAFT/);
  });

  it('no token-like argument is accepted by either tool', () => {
    for (const tool of full) {
      const keys = Object.keys(schemaOf(tool).properties);
      expect(keys.filter((k) => /access_token|refresh_token|secret|password|api_key|user_id|client_id/i.test(k))).toEqual([]);
    }
  });

  it('name helpers: exact names only', () => {
    expect(isLinkedInAdsToolkitTool('linkedin_ads_read')).toBe(true);
    expect(isLinkedInAdsToolkitTool('linkedin_ads_write')).toBe(true);
    for (const name of ['', 'LINKEDIN_ADS_READ', 'linkedin_ads_delete', ' linkedin_ads_read', 'x_ads_read', 'constructor']) {
      expect(isLinkedInAdsToolkitTool(name)).toBe(false);
    }
    expect(isLinkedInAdsToolkitWrite('linkedin_ads_write')).toBe(true);
    expect(isLinkedInAdsToolkitWrite('linkedin_ads_read')).toBe(false);
    expect(isLinkedInAdsToolkitWrite('LINKEDIN_ADS_WRITE')).toBe(false);
  });
});

describe('ENG-3468 LinkedIn Ads call surface', () => {
  const ENTITIES = [...Object.keys(LINKEDIN_ADS_WRITES), 'ACCOUNT', 'AD', 'constructor', 'toString', '__proto__', ''];
  const ACTIONS = [...new Set(Object.values(LINKEDIN_ADS_WRITES).flat()), 'DELETE', 'ARCHIVE', 'LIST_CAMPAIGNS', 'constructor', ''];

  it.each(LINKEDIN_ADS_READ_ACTIONS.map((a) => [a]))('read accepts %s', (action) => {
    expect(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action })).not.toThrow();
  });

  it('read refuses every write action and anything else', () => {
    for (const action of ['CREATE', 'UPDATE', 'PAUSE', 'ACTIVATE', 'DELETE', 'list_campaigns', ' LIST_CAMPAIGNS', 'constructor', '']) {
      expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action }))).toMatch(/action must be one of/);
    }
  });

  it('write: every entity and action pair is accepted only when the table lists it', () => {
    let accepted = 0;
    let refused = 0;
    for (const entity_type of ENTITIES) {
      for (const action of ACTIONS) {
        const listed = Object.prototype.hasOwnProperty.call(LINKEDIN_ADS_WRITES, entity_type) && LINKEDIN_ADS_WRITES[entity_type].includes(action);
        const call = () => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type, action });
        if (listed) {
          expect(call).not.toThrow();
          accepted += 1;
        } else {
          expect(refusal(call)).toMatch(/is not part of the LinkedIn Ads toolkit surface/);
          refused += 1;
        }
      }
    }
    expect(accepted).toBe(11);
    expect(refused).toBe(ENTITIES.length * ACTIONS.length - 11);
  });

  it('a creative cannot be updated', () => {
    expect(LINKEDIN_ADS_WRITES.CREATIVE).not.toContain('UPDATE');
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type: 'CREATIVE', action: 'UPDATE' }))).toMatch(/CREATIVE UPDATE/);
  });

  it.each([['lowercase', 'campaign', 'pause'], ['padded', ' CAMPAIGN', 'PAUSE '], ['mixed case', 'Campaign', 'Pause']])(
    'write refuses %s entity and action',
    (_name, entity_type, action) => {
      expect(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type, action })).toThrow(MetaToolkitRefusal);
    },
  );

  it.each([[['PAUSE']], [{ toString: () => 'PAUSE' }], [1], [null], [undefined], [true]])('an action of %p is refused on both tools', (action) => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action }))).toMatch(/action must be a string/);
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type: 'CAMPAIGN', action }))).toMatch(/action must be a string/);
  });

  it.each([[['CAMPAIGN']], [{ toString: () => 'CAMPAIGN' }], [1], [null], [undefined]])('an entity_type of %p is refused on the write tool', (entity_type) => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type, action: 'PAUSE' }))).toMatch(/entity_type must be a string/);
  });

  it.each([[undefined], [null], ['x'], [5], [[{ action: 'LIST_ACCOUNTS' }]]])('arguments of %p are refused', (args) => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, args))).toMatch(/arguments must be an object/);
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, args))).toMatch(/arguments must be an object/);
  });

  it.each([['linkedin_ads_delete'], ['x_ads_write'], ['meta_ads_write'], [''], ['LINKEDIN_ADS_WRITE']])('tool %p is not part of the toolkit', (name) => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(name, { entity_type: 'CAMPAIGN', action: 'PAUSE' }))).toMatch(/is not part of the LinkedIn Ads toolkit\.$/);
  });

  it('an argument the tool does not advertise is refused and named, at most five of them', () => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action: 'LIST_ACCOUNTS', nope: 1 }))).toBe('linkedin_ads_read does not accept: nope.');
    const many = { action: 'LIST_ACCOUNTS', a1: 1, a2: 1, a3: 1, a4: 1, a5: 1, a6: 1, a7: 1 };
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, many))).toBe('linkedin_ads_read does not accept: a1, a2, a3, a4, a5.');
  });

  it('the read tool refuses the write-only arguments, so a read cannot carry a confirmation', () => {
    for (const key of ['confirm', 'preview_token', 'entity_type', 'daily_budget']) {
      expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action: 'LIST_CAMPAIGNS', [key]: 'x' }))).toMatch(new RegExp(`does not accept: ${key}`));
    }
  });

  it.each([
    ['user_id'], ['client_id'], ['access_token'], ['override_tracking_check'], ['__proto__x'],
  ])('neither tool accepts %s', (key) => {
    expect(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action: 'LIST_ACCOUNTS', [key]: 'x' })).toThrow(MetaToolkitRefusal);
    expect(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type: 'CAMPAIGN', action: 'PAUSE', [key]: 'x' })).toThrow(MetaToolkitRefusal);
  });

  it.each([['status'], ['Status'], ['campaign_status'], ['STATUS_OVERRIDE']])('a %s argument on a write explains that creates are DRAFT', (key) => {
    const message = refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_WRITE_TOOL, { entity_type: 'CAMPAIGN', action: 'CREATE', [key]: 'ACTIVE' }));
    expect(message).toMatch(/^Status is not an argument\./);
    expect(message).toMatch(/always created as DRAFT/);
  });

  it('the DRAFT explanation is for writes only: an unknown status-like argument on a read is just named', () => {
    expect(refusal(() => assertLinkedInAdsToolkitCall(LINKEDIN_ADS_READ_TOOL, { action: 'LIST_CAMPAIGNS', campaign_status: 'ACTIVE' }))).toBe(
      'linkedin_ads_read does not accept: campaign_status.',
    );
  });

  it('every advertised argument is accepted by its own tool', () => {
    for (const tool of getLinkedInAdsToolkitManifest(true)) {
      const args: Record<string, unknown> = {};
      for (const key of Object.keys(schemaOf(tool).properties)) args[key] = 'x';
      args.action = tool.name === LINKEDIN_ADS_READ_TOOL ? 'LIST_ACCOUNTS' : 'PAUSE';
      if (tool.name === LINKEDIN_ADS_WRITE_TOOL) args.entity_type = 'CAMPAIGN';
      expect(() => assertLinkedInAdsToolkitCall(tool.name, args)).not.toThrow();
    }
  });
});

describe('ENG-3468 LinkedIn Ads gateway', () => {
  const caller = { userId: 'u1', authMethod: 'api_key' as const, apiKeyId: 'k1', clientId: 'c1' };
  const READ = { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS' } };
  const WRITE = { toolName: LINKEDIN_ADS_WRITE_TOOL, args: { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '77' } };

  function harness(over: Partial<Deps> = {}, accounts: unknown[] = [account('5001')]) {
    const order: string[] = [];
    const throttleCheck = jest.fn((key: string, max: number) => {
      expect(max).toBeGreaterThan(0);
      order.push(`throttle:${key}`);
      return { allowed: true, resetInMs: 0 };
    });
    const deps: Deps = {
      listAccounts: jest.fn(async () => {
        order.push('listAccounts');
        return accounts as Awaited<ReturnType<Deps['listAccounts']>>;
      }),
      now: () => NOW,
      meter: jest.fn(async () => {
        order.push('meter');
      }),
      recordWrite: jest.fn(async () => {
        order.push('recordWrite');
      }) as unknown as Deps['recordWrite'],
      accessError: (m: string) => new Error(`ACCESS:${m}`),
      writesEnabled: () => true,
      throttle: { check: throttleCheck },
      getToken: jest.fn(async () => {
        order.push('getToken');
        return { accessToken: FRESH_TOKEN, fresh: true };
      }) as unknown as Deps['getToken'],
      executeRead: jest.fn(async () => {
        order.push('executeRead');
        return { success: true, data: [] };
      }) as unknown as Deps['executeRead'],
      executeWrite: jest.fn(async () => {
        order.push('executeWrite');
        return { success: true, verification: 'CONFIRMED', id: '77' };
      }),
      ...over,
    };
    return { deps, order, throttleCheck };
  }

  const untouched = (deps: Deps, ...names: Array<keyof Deps>) => {
    for (const name of names) expect(deps[name]).not.toHaveBeenCalled();
  };

  describe('order', () => {
    it('a read: throttle, accounts, token, read, meter; no write record', async () => {
      const { deps, order } = harness();
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect(order).toEqual(['throttle:zoma-linkedin:u1', 'listAccounts', 'getToken', 'executeRead', 'meter']);
      untouched(deps, 'executeWrite', 'recordWrite');
    });

    it('a write: both throttles, accounts, token, write, write record, meter', async () => {
      const { deps, order } = harness();
      await handleLinkedInAdsToolkitCall(caller, WRITE, deps);
      expect(order).toEqual([
        'throttle:zoma-linkedin:u1', 'throttle:zoma-linkedin-write:u1', 'listAccounts', 'getToken', 'executeWrite', 'recordWrite', 'meter',
      ]);
      untouched(deps, 'executeRead');
    });

    it('a call outside the surface stops before the throttle', async () => {
      for (const request of [
        { toolName: 'linkedin_ads_delete', args: {} },
        { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'PAUSE' } },
        { toolName: LINKEDIN_ADS_WRITE_TOOL, args: { entity_type: 'CREATIVE', action: 'UPDATE' } },
        { toolName: LINKEDIN_ADS_WRITE_TOOL, args: { entity_type: 'CAMPAIGN', action: 'CREATE', status: 'ACTIVE' } },
        { toolName: LINKEDIN_ADS_READ_TOOL },
      ]) {
        const { deps, order } = harness();
        await expect(handleLinkedInAdsToolkitCall(caller, request, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
        expect(order).toEqual([]);
        untouched(deps, 'listAccounts', 'getToken', 'executeRead', 'executeWrite', 'recordWrite', 'meter');
      }
    });

    it('read mode: the write tool is refused before the throttle, with nothing metered; reads still work', async () => {
      const { deps, order } = harness({ writesEnabled: () => false });
      await expect(handleLinkedInAdsToolkitCall(caller, WRITE, deps)).rejects.toThrow(LINKEDIN_WRITES_NOT_AVAILABLE);
      expect(order).toEqual([]);
      untouched(deps, 'meter', 'recordWrite', 'executeWrite');
      await expect(handleLinkedInAdsToolkitCall(caller, READ, deps)).resolves.toEqual({ success: true, data: [] });
    });

    it('a write outside the surface is refused as such even in read mode', async () => {
      const { deps } = harness({ writesEnabled: () => false });
      await expect(
        handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_WRITE_TOOL, args: { entity_type: 'CREATIVE', action: 'UPDATE' } }, deps),
      ).rejects.toThrow(/not part of the LinkedIn Ads toolkit surface/);
    });
  });

  describe('throttle', () => {
    it('limits are 30 calls and 10 writes a minute, keyed by the caller', async () => {
      expect(LINKEDIN_ADS_CALLS_PER_MINUTE).toBe(30);
      expect(LINKEDIN_ADS_WRITES_PER_MINUTE).toBe(10);
      const { deps, throttleCheck } = harness();
      await handleLinkedInAdsToolkitCall({ ...caller, userId: 'someone-else' }, WRITE, deps);
      expect(throttleCheck.mock.calls).toEqual([
        ['zoma-linkedin:someone-else', 30],
        ['zoma-linkedin-write:someone-else', 10],
      ]);
    });

    it('a read is not counted against the write limit', async () => {
      const { deps, throttleCheck } = harness();
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect(throttleCheck.mock.calls).toEqual([['zoma-linkedin:u1', 30]]);
    });

    it.each([
      ['the call limit', 'zoma-linkedin:u1', 30_000, 30],
      ['the write limit', 'zoma-linkedin-write:u1', 4_001, 5],
      ['a limit about to reset', 'zoma-linkedin-write:u1', 0, 1],
    ])('a write blocked by %s gets a rate_limited result, is metered once, and reaches nothing', async (_name, blockedKey, resetInMs, seconds) => {
      const check = jest.fn((key: string) => (key === blockedKey ? { allowed: false, resetInMs } : { allowed: true, resetInMs: 0 }));
      const { deps } = harness({ throttle: { check } });
      const result = (await handleLinkedInAdsToolkitCall(caller, WRITE, deps)) as Result;
      expect(result).toMatchObject({ success: false, error_type: 'rate_limited', retry_after_seconds: seconds });
      expect(deps.meter).toHaveBeenCalledTimes(1);
      expect(deps.meter).toHaveBeenCalledWith(result);
      untouched(deps, 'listAccounts', 'getToken', 'executeWrite', 'recordWrite');
    });

    it('when both limits are hit, the call limit is the one reported', async () => {
      const check = jest.fn((key: string) => ({ allowed: false, resetInMs: key === 'zoma-linkedin:u1' ? 9_000 : 50_000 }));
      const { deps } = harness({ throttle: { check } });
      await expect(handleLinkedInAdsToolkitCall(caller, WRITE, deps)).resolves.toMatchObject({ retry_after_seconds: 9 });
    });
  });

  describe('account choice', () => {
    it('the only connected account is used when none is named', async () => {
      const { deps } = harness();
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect((deps.executeRead as jest.Mock).mock.calls[0][1]).toMatchObject({ accountId: '5001' });
    });

    it('a named account may be given as a urn, and its plain id is used', async () => {
      const { deps } = harness({}, [account('5001'), account('6002')]);
      await handleLinkedInAdsToolkitCall(caller, { ...READ, args: { ...READ.args, account_id: 'urn:li:sponsoredAccount:6002' } }, deps);
      expect((deps.executeRead as jest.Mock).mock.calls[0][1]).toMatchObject({ accountId: '6002', connectedAccountIds: ['5001', '6002'] });
    });

    it('several accounts and none named is a refusal that asks for account_id, before any token is fetched', async () => {
      const { deps } = harness({}, [account('5001'), account('6002')]);
      const call = handleLinkedInAdsToolkitCall(caller, READ, deps);
      await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
      await expect(call).rejects.toThrow(/Multiple LinkedIn Ads accounts are connected; pass account_id\./);
      untouched(deps, 'getToken', 'executeRead', 'meter');
    });

    it('an account that is not connected is a refusal naming the connected ids', async () => {
      const { deps } = harness({}, [account('5001'), account('6002')]);
      const call = handleLinkedInAdsToolkitCall(caller, { ...READ, args: { ...READ.args, account_id: '7777' } }, deps);
      await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
      await expect(call).rejects.toThrow("LinkedIn Ads account 7777 isn't connected; connected: 5001, 6002.");
      untouched(deps, 'getToken', 'executeRead', 'meter');
    });

    it('an account that is not connected, with nothing connected, says none', async () => {
      const { deps } = harness({}, []);
      await expect(handleLinkedInAdsToolkitCall(caller, { ...READ, args: { ...READ.args, account_id: '7777' } }, deps)).rejects.toThrow(
        "LinkedIn Ads account 7777 isn't connected; connected: none.",
      );
    });

    it('nothing connected and no account named is the injected access error', async () => {
      const { deps } = harness({}, []);
      const call = handleLinkedInAdsToolkitCall(caller, READ, deps);
      await expect(call).rejects.toThrow(/^ACCESS:No usable LinkedIn Ads account is connected/);
      await expect(call).rejects.not.toBeInstanceOf(MetaToolkitRefusal);
      untouched(deps, 'getToken', 'executeRead', 'meter');
    });

    it('a named account whose connection is unusable is the access error, not a refusal listing ids', async () => {
      const dead = account('5001', { refresh_token: undefined, token_expires_at: NOW - 1 });
      const { deps } = harness({}, [dead]);
      const call = handleLinkedInAdsToolkitCall(caller, { ...READ, args: { ...READ.args, account_id: '5001' } }, deps);
      await expect(call).rejects.toThrow(/^ACCESS:/);
      untouched(deps, 'getToken', 'executeRead');
    });

    it('rows that are not LinkedIn ad accounts are ignored', async () => {
      const rows = [
        { ...account('9001'), platform: 'meta' },
        account('9002', { account_type: 'member' }),
        account('5001'),
      ];
      const { deps } = harness({}, rows);
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect((deps.executeRead as jest.Mock).mock.calls[0][1]).toMatchObject({ accountId: '5001', connectedAccountIds: ['5001'] });
    });

    it('accounts are listed for the caller, once', async () => {
      const { deps } = harness();
      await handleLinkedInAdsToolkitCall({ ...caller, userId: 'u9' }, READ, deps);
      expect((deps.listAccounts as jest.Mock).mock.calls).toEqual([['u9']]);
    });

    it('accounts are listed for the caller even when the call names an account', async () => {
      const { deps } = harness();
      await handleLinkedInAdsToolkitCall(caller, { ...READ, args: { ...READ.args, account_id: '5001' } }, deps);
      expect((deps.listAccounts as jest.Mock).mock.calls).toEqual([['u1']]);
    });
  });

  describe('token and session', () => {
    it('the token is fetched for the caller on their own account', async () => {
      const own = account('5001');
      const { deps } = harness({}, [own]);
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect((deps.getToken as jest.Mock).mock.calls).toEqual([['u1', own]]);
    });

    it('the token is fetched for the owner on an org-shared account, while the write runs as the caller', async () => {
      const shared = account('5001', {}, { userId: 'teammate-7' });
      const { deps } = harness({}, [shared]);
      await handleLinkedInAdsToolkitCall(caller, WRITE, deps);
      expect((deps.getToken as jest.Mock).mock.calls).toEqual([['teammate-7', shared]]);
      expect((deps.executeWrite as jest.Mock).mock.calls[0][0]).toBe('u1');
      expect((deps.recordWrite as jest.Mock).mock.calls[0][0]).toMatchObject({ userId: 'u1' });
    });

    it('the session carries the fresh token, never the stored one, plus currency, scopes and the fresh flag', async () => {
      const sleep = jest.fn();
      const { deps } = harness({ sleep }, [account('5001', { currency: ' eur ', scopes: ['r_ads', 7] })]);
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      const session = (deps.executeRead as jest.Mock).mock.calls[0][1];
      expect(session).toEqual({
        accountId: '5001',
        accessToken: FRESH_TOKEN,
        currency: 'EUR',
        freshToken: true,
        renewToken: expect.any(Function),
        connectedAccountIds: ['5001'],
        scopes: ['r_ads', '7'],
        sleep,
      });
      expect(JSON.stringify(session)).not.toContain(ACCESS_SECRET);
      expect(JSON.stringify(session)).not.toContain(REFRESH_SECRET);
    });

    it.each([[undefined], [null], [840], [{}]])('a currency of %p becomes an empty string; missing scopes stay undefined', async (currency) => {
      const { deps } = harness({}, [account('5001', { currency, scopes: 'r_ads' })]);
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      expect((deps.executeRead as jest.Mock).mock.calls[0][1]).toMatchObject({ currency: '', scopes: undefined });
    });

    it('a LinkedIn connection error becomes the access error; nothing runs and only a failed call is recorded', async () => {
      const { deps } = harness({ getToken: jest.fn().mockRejectedValue(new LinkedInConnectionError('reconnect', 'please reconnect')) as unknown as Deps['getToken'] });
      await expect(handleLinkedInAdsToolkitCall(caller, WRITE, deps)).rejects.toThrow('ACCESS:please reconnect');
      untouched(deps, 'executeWrite', 'recordWrite');
      expect((deps.meter as jest.Mock).mock.calls).toEqual([[{ success: false, errorCode: 'login_reconnect' }]]); // ENG-3634: success false, so never counted or billed
    });

    it('any other token error is passed on unchanged', async () => {
      const boom = new Error('table unavailable');
      const { deps } = harness({ getToken: jest.fn().mockRejectedValue(boom) as unknown as Deps['getToken'] });
      await expect(handleLinkedInAdsToolkitCall(caller, READ, deps)).rejects.toBe(boom);
      untouched(deps, 'executeRead', 'meter');
    });

    it('the executor gets a copy of the arguments; the request object is left as it was', async () => {
      const args = { action: 'LIST_CAMPAIGNS', status: undefined } as Record<string, unknown>;
      delete args.status;
      const request = { toolName: LINKEDIN_ADS_READ_TOOL, args };
      const { deps } = harness();
      await handleLinkedInAdsToolkitCall(caller, request, deps);
      const passed = (deps.executeRead as jest.Mock).mock.calls[0][0];
      expect(passed).toEqual(args);
      expect(passed).not.toBe(args);
      expect(request.args).toEqual({ action: 'LIST_CAMPAIGNS' });
    });

    it('neither the stored nor the fresh token appears in a result or a thrown message', async () => {
      const { deps } = harness();
      for (const request of [READ, WRITE]) {
        expect(JSON.stringify(await handleLinkedInAdsToolkitCall(caller, request, deps))).not.toMatch(/SECRET|fresh-token/);
      }
      const failing = harness({}, [account('5001'), account('6002')]);
      for (const args of [READ.args, { ...READ.args, account_id: '7777' }]) {
        const message = await handleLinkedInAdsToolkitCall(caller, { ...READ, args }, failing.deps).then(() => '', (e: Error) => e.message);
        expect(message.length).toBeGreaterThan(0);
        expect(message).not.toMatch(/SECRET|fresh-token/);
      }
    });
  });

  describe('write record and metering', () => {
    it('a write with a verdict is recorded once, with this exact payload', async () => {
      const { deps } = harness();
      await handleLinkedInAdsToolkitCall(caller, { ...WRITE, sessionId: 's-1', userAgent: 'agent/1.0' }, deps);
      expect((deps.recordWrite as jest.Mock).mock.calls).toEqual([[
        {
          product: 'zoma',
          userId: 'u1',
          toolName: 'linkedin_ads_write',
          authMethod: 'api_key',
          apiKeyId: 'k1',
          clientId: 'c1',
          sessionId: 's-1',
          userAgent: 'agent/1.0',
          platform: 'linkedin_ads',
          entityType: 'CAMPAIGN',
          action: 'PAUSE',
          verification: 'CONFIRMED',
          objectId: '77',
        },
      ]]);
    });

    it.each([['UNCONFIRMED'], ['FAILED'], ['']])('a write with verdict %p is recorded with that verdict', async (verification) => {
      const { deps } = harness({ executeWrite: jest.fn().mockResolvedValue({ success: true, verification }) });
      await handleLinkedInAdsToolkitCall(caller, WRITE, deps);
      expect((deps.recordWrite as jest.Mock).mock.calls[0][0]).toMatchObject({ verification, objectId: undefined });
    });

    it.each([
      ['a preview', { success: true, preview_token: 'p', preview: {} }],
      ['a refusal', { success: false, message: 'no' }],
      ['a non-string verdict', { success: true, verification: true }],
      ['an empty result', undefined],
    ])('%s is not recorded as a write, and is still metered', async (_name, result) => {
      const { deps } = harness({ executeWrite: jest.fn().mockResolvedValue(result) });
      await expect(handleLinkedInAdsToolkitCall(caller, WRITE, deps)).resolves.toEqual(result);
      untouched(deps, 'recordWrite');
      expect((deps.meter as jest.Mock).mock.calls).toEqual([[result]]);
    });

    it('a read is never recorded as a write, even when its result has a verification field', async () => {
      const { deps } = harness({ executeRead: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED' }) as unknown as Deps['executeRead'] });
      await handleLinkedInAdsToolkitCall(caller, READ, deps);
      untouched(deps, 'recordWrite');
      expect(deps.meter).toHaveBeenCalledTimes(1);
    });

    it('the meter gets the same object the caller gets', async () => {
      const { deps } = harness();
      const result = await handleLinkedInAdsToolkitCall(caller, WRITE, deps);
      expect((deps.meter as jest.Mock).mock.calls[0][0]).toBe(result);
    });

    it('a failed write record is noted on the result, the call still succeeds and is still metered', async () => {
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const { deps } = harness({ recordWrite: jest.fn().mockRejectedValue(new Error('usage table down')) as unknown as Deps['recordWrite'] });
        const result = (await handleLinkedInAdsToolkitCall(caller, WRITE, deps)) as Result;
        expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', metering: 'failed: this write executed but was not recorded in usage' });
        expect(deps.meter).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/SECRET|fresh-token/);
      } finally {
        errorLog.mockRestore();
      }
    });

    it.each([['executeRead', READ], ['executeWrite', WRITE]] as const)('when %s throws, the error is passed on and nothing is metered or recorded', async (name, request) => {
      const boom = new Error('LinkedIn 500');
      const { deps } = harness({ [name]: jest.fn().mockRejectedValue(boom) } as Partial<Deps>);
      await expect(handleLinkedInAdsToolkitCall(caller, request, deps)).rejects.toBe(boom);
      untouched(deps, 'meter', 'recordWrite');
    });
  });

  describe('refuseLinkedInWriteWhenNotOffered', () => {
    it('refuses only the write tool, only while writes are off', () => {
      expect(refusal(() => refuseLinkedInWriteWhenNotOffered(LINKEDIN_ADS_WRITE_TOOL, () => false))).toBe(LINKEDIN_WRITES_NOT_AVAILABLE);
      expect(() => refuseLinkedInWriteWhenNotOffered(LINKEDIN_ADS_WRITE_TOOL, () => true)).not.toThrow();
      for (const name of [LINKEDIN_ADS_READ_TOOL, 'x_ads_write', 'meta_ads_write', '']) {
        expect(() => refuseLinkedInWriteWhenNotOffered(name, () => false)).not.toThrow();
      }
    });

    it('does not ask whether writes are on for a tool that is not the write tool', () => {
      const writesEnabled = jest.fn(() => false);
      refuseLinkedInWriteWhenNotOffered(LINKEDIN_ADS_READ_TOOL, writesEnabled);
      expect(writesEnabled).not.toHaveBeenCalled();
    });
  });
});
