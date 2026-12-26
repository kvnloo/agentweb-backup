/**
 * ENG-3460 (ENG-2912.bw) — contract tests for googleToolkitManifest.ts and googleToolkitGateway.ts.
 *
 * Mocked only: the Emma Google handlers throw if reached, and every gateway dependency is injected.
 *
 * Covers what the existing Google suites do not: the advertised schemas as a whole (unique names,
 * valid shapes, annotations that agree with the actions each tool takes), every cell of the
 * entity/action surface, the read path's own guards, the read shaping, and the order in which the
 * gateway checks the surface, resolves the account and meters. aw_ key scope is enforced one layer
 * up, in metaToolkitGateway, and is pinned over the whole manifest by eng3346; it is checked here
 * for the three advertised Google tools and the reporting tool.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn(() => { throw new Error('live Google call in a contract test'); }),
  handleCallGoogleAdsReportingApi: jest.fn(() => { throw new Error('live Google call in a contract test'); }),
}));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import {
  GOOGLE_DIRECT_WRITES, GOOGLE_GUARDED_WRITES, GOOGLE_READ_ACTIONS, GOOGLE_TOOLKIT_TOOL_NAMES,
  assertGoogleToolkitCall, executeGoogleToolkitRead, getGoogleToolkitManifest,
  isGoogleGuardedWrite, isGoogleToolkitTool, isGoogleToolkitWrite, shapeGoogleToolkitRead,
} from '../googleToolkitManifest';
import { googleWriteKind, handleGoogleToolkitCall, type GoogleToolkitGatewayDeps } from '../googleToolkitGateway';
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { getToolkitToolAnnotations } from '../toolkitToolAnnotations';
import type { McpToolRegistry } from '../server/registry';

interface Schema {
  type?: string;
  enum?: unknown[];
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
}
interface Def { name: string; description: string; inputSchema: Schema }

const API = 'call_google_ads_api';
const REPORTING = 'call_google_ads_reporting_api';
const CID = '1234567890';
const NOW = Date.parse('2026-12-18T00:00:00Z');
const manifest = (): Def[] => getGoogleToolkitManifest() as unknown as Def[];
const tool = (name: string): Def => {
  const found = manifest().find((d) => d.name === name);
  if (!found) throw new Error(`tool ${name} is not in the manifest`);
  return found;
};
const cells = (table: Record<string, readonly string[]>) =>
  Object.entries(table).flatMap(([entity_type, actions]) => actions.map((action) => [entity_type, action] as const));
const READS = cells(GOOGLE_READ_ACTIONS);
const GUARDED = cells(GOOGLE_GUARDED_WRITES);
const DIRECT = cells(GOOGLE_DIRECT_WRITES);

describe('ENG-3460 Google manifest: advertised schemas', () => {
  const JSON_TYPES = ['object', 'string', 'number', 'boolean', 'array', 'integer'];
  function walk(schema: Schema, path: string, out: Array<[string, Schema]> = []): Array<[string, Schema]> {
    out.push([path, schema]);
    for (const [k, v] of Object.entries(schema.properties ?? {})) walk(v, `${path}.${k}`, out);
    if (schema.items) walk(schema.items, `${path}[]`, out);
    return out;
  }

  it('lists four uniquely named tools and never the legacy catch-all name', () => {
    const names = manifest().map((d) => d.name);
    expect(names).toEqual(['google_ads_read', 'google_ads_write', 'google_ads_remove', REPORTING]);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(API);
  });

  it('every tool has a real description and an object schema whose required keys exist', () => {
    for (const def of manifest()) {
      expect([def.name, typeof def.description === 'string' && def.description.trim().length > 40]).toEqual([def.name, true]);
      expect([def.name, /undefined|\[object Object\]/.test(def.description)]).toEqual([def.name, false]);
      expect([def.name, def.inputSchema.type]).toEqual([def.name, 'object']);
      const props = Object.keys(def.inputSchema.properties ?? {});
      expect([def.name, props.length > 0]).toEqual([def.name, true]);
      for (const key of def.inputSchema.required ?? []) expect([def.name, key, props.includes(key)]).toEqual([def.name, key, true]);
      expect(() => JSON.stringify(def)).not.toThrow();
    }
  });

  it('every nested type is a JSON-schema type, enums are non-empty and unique, arrays declare their items', () => {
    for (const def of manifest()) {
      for (const [path, node] of walk(def.inputSchema, def.name)) {
        if (node.type !== undefined) expect([path, JSON_TYPES.includes(String(node.type))]).toEqual([path, true]);
        if (node.enum) expect([path, node.enum.length > 0 && new Set(node.enum).size === node.enum.length]).toEqual([path, true]);
        if (node.type === 'array') expect([path, typeof node.items?.type]).toEqual([path, 'string']);
      }
    }
  });

  it('the three split tools require customer_id, entity_type and action, and type them as strings', () => {
    for (const name of ['google_ads_read', 'google_ads_write', 'google_ads_remove']) {
      const def = tool(name);
      expect([name, def.inputSchema.required]).toEqual([name, ['customer_id', 'entity_type', 'action']]);
      for (const key of ['customer_id', 'entity_type', 'action']) expect([name, key, def.inputSchema.properties?.[key].type]).toEqual([name, key, 'string']);
    }
  });

  it('each split tool advertises only entities and actions the surface accepts for its kind', () => {
    const enumOf = (name: string, key: string) => (tool(name).inputSchema.properties?.[key].enum ?? []) as string[];
    expect(enumOf('google_ads_read', 'entity_type').sort()).toEqual(Object.keys(GOOGLE_READ_ACTIONS).sort());
    expect(enumOf('google_ads_read', 'action').sort()).toEqual([...new Set(READS.map(([, a]) => a))].sort());

    const writes = [...GUARDED, ...DIRECT].filter(([, a]) => a !== 'REMOVE');
    expect(enumOf('google_ads_write', 'entity_type').sort()).toEqual([...new Set(writes.map(([e]) => e))].sort());
    expect(enumOf('google_ads_write', 'action').sort()).toEqual([...new Set(writes.map(([, a]) => a))].sort());

    const removes = GUARDED.filter(([, a]) => a === 'REMOVE');
    expect(enumOf('google_ads_remove', 'entity_type').sort()).toEqual([...new Set(removes.map(([e]) => e))].sort());
    expect(enumOf('google_ads_remove', 'action')).toEqual(['REMOVE']);
  });

  it('no advertised action of the read tool is a write, and every advertised write action is one somewhere', () => {
    const actions = (name: string) => (tool(name).inputSchema.properties?.action.enum ?? []) as string[];
    const entities = (name: string) => (tool(name).inputSchema.properties?.entity_type.enum ?? []) as string[];
    for (const entity_type of entities('google_ads_read')) {
      for (const action of actions('google_ads_read')) expect([entity_type, action, isGoogleToolkitWrite(API, { entity_type, action })]).toEqual([entity_type, action, false]);
    }
    for (const name of ['google_ads_write', 'google_ads_remove']) {
      for (const action of actions(name)) {
        expect([name, action, entities(name).some((entity_type) => isGoogleToolkitWrite(API, { entity_type, action }))]).toEqual([name, action, true]);
      }
    }
  });

  it('annotations agree with the split: read and reporting are read-only, write and remove are not, and remove is marked destructive', () => {
    for (const name of ['google_ads_read', REPORTING]) {
      expect([name, getToolkitToolAnnotations(name)]).toEqual([name, expect.objectContaining({ readOnlyHint: true, destructiveHint: false })]);
    }
    for (const name of ['google_ads_write', 'google_ads_remove']) expect([name, getToolkitToolAnnotations(name).readOnlyHint]).toEqual([name, false]);
    expect(getToolkitToolAnnotations('google_ads_remove').destructiveHint).toBe(true);
    for (const def of manifest()) {
      const hints = getToolkitToolAnnotations(def.name);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect([def.name, hint, typeof hints[hint]]).toEqual([def.name, hint, 'boolean']);
      }
    }
  });

  it('inputs an outside caller must not send are not advertised on any tool', () => {
    for (const def of manifest()) {
      for (const gone of ['client_id', 'override_tracking_check', 'tracking_override_token']) {
        expect([def.name, gone, def.inputSchema.properties?.[gone]]).toEqual([def.name, gone, undefined]);
      }
    }
  });

  it('the read tool does not advertise the confirm inputs; write and remove do', () => {
    expect(tool('google_ads_read').inputSchema.properties?.confirm).toBeUndefined();
    expect(tool('google_ads_read').inputSchema.properties?.preview_token).toBeUndefined();
    for (const name of ['google_ads_write', 'google_ads_remove']) {
      expect([name, tool(name).inputSchema.properties?.confirm?.type]).toEqual([name, 'boolean']);
      expect([name, tool(name).inputSchema.properties?.preview_token?.type]).toEqual([name, 'string']);
    }
  });

  it('builds fresh definitions each time and leaves the shared registry definition untouched', () => {
    const first = manifest();
    (first[1].inputSchema.properties as Record<string, Schema>).client_id = { type: 'string' };
    first[0].name = 'tampered';
    expect(manifest().map((d) => d.name)).toEqual(['google_ads_read', 'google_ads_write', 'google_ads_remove', REPORTING]);
    expect(tool('google_ads_write').inputSchema.properties?.client_id).toBeUndefined();
  });

  it('fails loudly, naming the tool, when the registry is missing one', () => {
    const empty = { getTool: () => undefined } as unknown as McpToolRegistry;
    expect(() => getGoogleToolkitManifest(empty)).toThrow(/call_google_ads_api is not registered/);
  });
});

describe('ENG-3460 Google manifest: surface', () => {
  it('knows exactly its two dispatch names', () => {
    expect([...GOOGLE_TOOLKIT_TOOL_NAMES]).toEqual([API, REPORTING]);
    for (const name of [API, REPORTING]) expect(isGoogleToolkitTool(name)).toBe(true);
    for (const name of ['', 'google_ads_read', 'CALL_GOOGLE_ADS_API', `${API} `, 'call_meta_marketing_api', 'toString']) expect(isGoogleToolkitTool(name)).toBe(false);
  });

  it('no entity/action cell is both a read and a write, or both guarded and direct', () => {
    for (const [entity_type, action] of READS) expect([entity_type, action, isGoogleToolkitWrite(API, { entity_type, action })]).toEqual([entity_type, action, false]);
    for (const [entity_type, action] of DIRECT) expect([entity_type, action, isGoogleGuardedWrite(API, { entity_type, action })]).toEqual([entity_type, action, false]);
    for (const [entity_type, action] of GUARDED) expect([entity_type, action, (GOOGLE_DIRECT_WRITES[entity_type] ?? []).includes(action)]).toEqual([entity_type, action, false]);
  });

  it.each([...READS, ...GUARDED, ...DIRECT])('%s %s is inside the surface', (entity_type, action) => {
    expect(() => assertGoogleToolkitCall(API, { entity_type, action })).not.toThrow();
  });

  it('every other entity/action pairing built from the known names is refused', () => {
    const allowed = new Set([...READS, ...GUARDED, ...DIRECT].map(([e, a]) => `${e} ${a}`));
    const entities = [...new Set([...READS, ...GUARDED, ...DIRECT].map(([e]) => e)), 'CAMPAIGN_ASSET', 'CONVERSION'];
    const actions = [...new Set([...READS, ...GUARDED, ...DIRECT].map(([, a]) => a)), 'ATTACH', 'DELETE'];
    let refused = 0;
    for (const entity_type of entities) {
      for (const action of actions) {
        if (allowed.has(`${entity_type} ${action}`)) continue;
        expect([entity_type, action, (() => { try { assertGoogleToolkitCall(API, { entity_type, action }); return 'allowed'; } catch (e) { return e instanceof MetaToolkitRefusal ? 'refused' : 'other error'; } })()])
          .toEqual([entity_type, action, 'refused']);
        refused += 1;
      }
    }
    expect(refused).toBeGreaterThan(80);
  });

  it.each([
    ['lowercase names', { entity_type: 'campaign', action: 'list' }],
    ['padded names', { entity_type: ' CAMPAIGN', action: 'LIST ' }],
    ['no arguments', undefined],
    ['null arguments', null],
    ['empty arguments', {}],
    ['array values', { entity_type: ['CAMPAIGN', 'BUDGET'], action: 'LIST' }],
  ])('refuses %s with a toolkit refusal', (_label, args) => {
    expect(() => assertGoogleToolkitCall(API, args)).toThrow(MetaToolkitRefusal);
  });

  it('names the refused tool, or the refused entity and action, in the message', () => {
    expect(() => assertGoogleToolkitCall('send_email', {})).toThrow('Tool send_email is not part of the Google Ads toolkit.');
    expect(() => assertGoogleToolkitCall(API, { entity_type: 'CAMPAIGN', action: 'REMOVE' })).toThrow('CAMPAIGN REMOVE is not part of the Google Ads toolkit surface.');
  });

  it.each([
    ['client_id', { client_id: 'c1' }],
    ['client_id null', { client_id: null }],
    ['override_tracking_check false', { override_tracking_check: false }],
    ['tracking_override_token', { tracking_override_token: 'abc' }],
  ])('refuses %s on both tools, including reads and reports', (_label, extra) => {
    expect(() => assertGoogleToolkitCall(API, { entity_type: 'CAMPAIGN', action: 'LIST', ...extra })).toThrow(MetaToolkitRefusal);
    expect(() => assertGoogleToolkitCall(API, { entity_type: 'BUDGET', action: 'CREATE', ...extra })).toThrow(MetaToolkitRefusal);
    expect(() => assertGoogleToolkitCall(REPORTING, { mode: 'dashboard', ...extra })).toThrow(MetaToolkitRefusal);
  });

  it('the reporting tool accepts any mode and is never a write', () => {
    for (const args of [undefined, {}, { mode: 'dashboard' }, { mode: 'serving_chain' }]) {
      expect(() => assertGoogleToolkitCall(REPORTING, args)).not.toThrow();
      expect(isGoogleToolkitWrite(REPORTING, args)).toBe(false);
      expect(isGoogleGuardedWrite(REPORTING, args)).toBe(false);
    }
  });

  // ENG-3723: write arguments on a report used to be ignored; now the call is refused.
  it.each([['BUDGET', 'CREATE'], ['ASSET', 'UPLOAD']])('the reporting tool refuses %s %s and never sees it as a write', (entity_type, action) => {
    expect(() => assertGoogleToolkitCall(REPORTING, { entity_type, action })).toThrow(MetaToolkitRefusal);
    expect(isGoogleToolkitWrite(REPORTING, { entity_type, action })).toBe(false);
    expect(isGoogleGuardedWrite(REPORTING, { entity_type, action })).toBe(false);
  });
});

describe('ENG-3460 Google manifest: read path', () => {
  const registry = () => {
    const execute = jest.fn().mockResolvedValue({ success: true, results: [] });
    return { execute, registry: { execute } as unknown as McpToolRegistry };
  };

  it.each([[undefined], [null], [{}], [{ userId: '' }]])('refuses a context of %p before the handler runs', async (context) => {
    const r = registry();
    await expect(executeGoogleToolkitRead(API, { entity_type: 'CAMPAIGN', action: 'LIST' }, context as unknown as { userId: string }, r.registry))
      .rejects.toThrow('Google Ads toolkit calls require an authenticated user.');
    expect(r.execute).not.toHaveBeenCalled();
  });

  it.each([...GUARDED, ...DIRECT])('never runs the %s %s write through the read handler', async (entity_type, action) => {
    const r = registry();
    await expect(executeGoogleToolkitRead(API, { entity_type, action }, { userId: 'u1' }, r.registry)).rejects.toThrow('Writes go through the guarded write path.');
    expect(r.execute).not.toHaveBeenCalled();
  });

  it('refuses a call outside the surface before the handler runs', async () => {
    const r = registry();
    await expect(executeGoogleToolkitRead(API, { entity_type: 'CAMPAIGN', action: 'REMOVE' }, { userId: 'u1' }, r.registry)).rejects.toThrow(MetaToolkitRefusal);
    await expect(executeGoogleToolkitRead('send_email', {}, { userId: 'u1' }, r.registry)).rejects.toThrow(MetaToolkitRefusal);
    expect(r.execute).not.toHaveBeenCalled();
  });

  it('passes the caller, session and the outside-caller flag to the handler', async () => {
    const r = registry();
    const args = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'LIST' };
    await executeGoogleToolkitRead(API, args, { userId: 'u1', sessionId: 's1' }, r.registry);
    expect(r.execute).toHaveBeenCalledWith(API, args, { userId: 'u1', sessionId: 's1', externalMcp: true });
  });

  it('a handler failure reaches the caller unchanged', async () => {
    const r = registry();
    r.execute.mockRejectedValueOnce(new Error('google 500'));
    await expect(executeGoogleToolkitRead(REPORTING, { mode: 'dashboard' }, { userId: 'u1' }, r.registry)).rejects.toThrow('google 500');
  });
});

describe('ENG-3460 Google manifest: read shaping', () => {
  const chain = (report: unknown, extra: Record<string, unknown> = {}) =>
    shapeGoogleToolkitRead(REPORTING, { mode: 'serving_chain' }, { success: false, error: 'the whole report again', report, ...extra });

  it('a delivering campaign is a success that is serving and ready', () => {
    expect(chain({ state: 'DELIVERING' })).toEqual({ success: true, report: { state: 'DELIVERING' }, serving_state: 'DELIVERING', serving: true, ready: true });
  });

  it('a ready campaign is ready but not serving; a paused or blocked one is neither, and still a success', () => {
    expect(chain({ state: 'READY' })).toMatchObject({ success: true, serving: false, ready: true });
    expect(chain({ state: 'PAUSED' })).toMatchObject({ success: true, serving_state: 'PAUSED', serving: false, ready: false });
    expect(chain({ state: 'BLOCKED' })).toMatchObject({ success: true, serving: false, ready: false });
  });

  it('drops the repeated error text from an answered report and keeps the other fields', () => {
    const out = chain({ state: 'PAUSED' }, { customer_id: CID });
    expect(out).not.toHaveProperty('error');
    expect(out.customer_id).toBe(CID);
  });

  it('an unverified report is a failure whose one-line error lists up to five unverified reasons', () => {
    const blockers = [
      { state: 'BLOCKED', reason: 'not this one' },
      null,
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ state: 'UNVERIFIED', reason: `reason ${n}` })),
    ];
    const out = chain({ state: 'UNVERIFIED', blockers });
    expect(out).toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
    expect(out.error).toBe('Serving status could not be verified: reason 1; reason 2; reason 3; reason 4; reason 5.');
    expect(out).not.toHaveProperty('serving');
    expect(out).not.toHaveProperty('ready');
  });

  it.each([[{}], [{ state: 'UNVERIFIED' }], [{ state: 'UNVERIFIED', blockers: 'none' }], [{ state: 'UNVERIFIED', blockers: [] }]])(
    'a report of %p is unverified with a fallback reason, never a success',
    (report) => {
      expect(chain(report)).toMatchObject({ success: false, serving_state: 'UNVERIFIED', error: 'Serving status could not be verified: no campaigns returned.' });
    },
  );

  it('removes tag snippets from a conversion action list and keeps the rest of each action', () => {
    const result = { success: true, conversionActions: [{ id: '1', name: 'Lead', tagSnippets: [{ html: '<script>' }] }, { id: '2', name: 'Sale' }] };
    expect(shapeGoogleToolkitRead(API, { entity_type: 'CONVERSION_ACTION', action: 'LIST' }, result))
      .toEqual({ success: true, conversionActions: [{ id: '1', name: 'Lead' }, { id: '2', name: 'Sale' }] });
    expect(result.conversionActions[0]).toHaveProperty('tagSnippets');
  });

  it('returns every other result as the same object', () => {
    const cases: Array<[string, unknown, unknown]> = [
      [REPORTING, { mode: 'dashboard' }, { success: true, report: { state: 'DELIVERING' } }],
      [REPORTING, { mode: 'serving_chain' }, { success: false, error: 'no report' }],
      [API, { entity_type: 'CAMPAIGN', action: 'LIST' }, { conversionActions: [{ tagSnippets: [] }] }],
      [API, { entity_type: 'CONVERSION_ACTION', action: 'LIST' }, { conversionActions: 'none' }],
      [API, { entity_type: 'CONVERSION_ACTION', action: 'LIST' }, null],
      [API, undefined, undefined],
    ];
    for (const [name, args, result] of cases) expect(shapeGoogleToolkitRead(name, args, result)).toBe(result);
  });
});

describe('ENG-3460 Google gateway', () => {
  const account = (customerId: string, config: Record<string, unknown> = {}) => ({
    platform: 'google_ads', account_id: customerId, account_name: `Acct ${customerId}`,
    config: { account_type: 'google_ads', customer_id: customerId, currency: 'USD', access_token: 't', refresh_token: 'r', ...config },
  });
  function gateway(over: { accounts?: unknown[]; write?: unknown; read?: unknown } = {}) {
    const order: string[] = [];
    const raw = {
      listAccounts: jest.fn(async () => { order.push('listAccounts'); return over.accounts ?? [account(CID)]; }),
      now: () => NOW,
      meter: jest.fn(async () => { order.push('meter'); }),
      recordWrite: jest.fn(async () => { order.push('recordWrite'); }),
      executeWrite: jest.fn(async () => { order.push('executeWrite'); return 'write' in over ? over.write : { status: 'PREVIEW' }; }),
      executeRead: jest.fn(async () => { order.push('executeRead'); return over.read ?? { success: true, results: [] }; }),
      accessError: (message: string) => Object.assign(new Error(message), { status: 403 }),
    };
    return { deps: raw as unknown as GoogleToolkitGatewayDeps, raw, order };
  }
  const caller = { userId: 'u1', authMethod: 'oauth' as const, clientId: 'client-1' };
  const call = (g: ReturnType<typeof gateway>, toolName: string, args?: Record<string, unknown>, extra: { sessionId?: string; userAgent?: string } = {}) =>
    handleGoogleToolkitCall(caller, { toolName, args, ...extra }, g.deps);

  it.each([
    ['an unknown tool', 'send_email', {}],
    ['an advertised split name that was not mapped first', 'google_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['an action outside the surface', API, { entity_type: 'CAMPAIGN', action: 'REMOVE' }],
    ['client_id', API, { entity_type: 'CAMPAIGN', action: 'LIST', client_id: 'c1' }],
    ['a tracking override', REPORTING, { mode: 'dashboard', override_tracking_check: true }],
  ])('refuses %s before reading accounts, calling Google or metering', async (_label, toolName, args) => {
    const g = gateway();
    await expect(call(g, toolName, args)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(g.order).toEqual([]);
  });

  it('a missing args object is refused, not a crash', async () => {
    const g = gateway();
    await expect(call(g, API, undefined)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(g.order).toEqual([]);
  });

  it('a read resolves the account, runs once and is metered once, in that order, and records no write', async () => {
    const g = gateway({ read: { success: true, campaigns: [] } });
    const out = await call(g, API, { entity_type: 'CAMPAIGN', action: 'LIST' }, { sessionId: 's1' });
    expect(out).toEqual({ success: true, campaigns: [] });
    expect(g.order).toEqual(['listAccounts', 'executeRead', 'meter']);
    expect(g.raw.listAccounts).toHaveBeenCalledWith('u1');
    expect(g.raw.executeRead).toHaveBeenCalledWith(API, { entity_type: 'CAMPAIGN', action: 'LIST', customer_id: CID }, { userId: 'u1', sessionId: 's1' });
    expect(g.raw.meter).toHaveBeenCalledWith(out);
  });

  it.each([['BUDGET', 'CREATE'], ['ASSET', 'UPLOAD']])('a reporting call carrying %s %s is refused before anything runs', async (entity_type, action) => {
    const g = gateway();
    await expect(call(g, REPORTING, { entity_type, action, mode: 'dashboard' })).rejects.toThrow('does not take entity_type, action.');
    expect(g.order).toEqual([]);
  });

  it('a read whose result carries a verification field records no write', async () => {
    const g = gateway({ read: { success: true, verification: 'CONFIRMED', id: 'x' } });
    await call(g, API, { entity_type: 'CAMPAIGN', action: 'LIST' });
    expect(g.order).toEqual(['listAccounts', 'executeRead', 'meter']);
  });

  it('fills in the only connected customer and accepts a dashed id for it', async () => {
    const g = gateway();
    await call(g, API, { entity_type: 'CAMPAIGN', action: 'LIST', customer_id: '123-456-7890' });
    expect(g.raw.executeRead).toHaveBeenCalledWith(API, expect.objectContaining({ customer_id: CID }), expect.anything());
  });

  it('does not alter the caller\'s own args object', async () => {
    const g = gateway();
    const args = { entity_type: 'CAMPAIGN', action: 'LIST' };
    await call(g, API, args);
    expect(args).toEqual({ entity_type: 'CAMPAIGN', action: 'LIST' });
  });

  it('several usable accounts and no customer_id is a refusal that asks for one, not an access error', async () => {
    const g = gateway({ accounts: [account(CID), account('5555555555')] });
    const failure = await call(g, API, { entity_type: 'CAMPAIGN', action: 'LIST' }).catch((e) => e);
    expect(failure).toBeInstanceOf(MetaToolkitRefusal);
    expect(failure.message).toBe('Multiple Google Ads accounts are connected; pass customer_id.');
    expect(failure).not.toHaveProperty('status');
    expect(g.order).toEqual(['listAccounts']);
  });

  it.each([
    ['no Google account connected', [], undefined],
    ['only another platform connected', [{ ...account(CID), platform: 'meta' }], undefined],
    ['a customer the caller cannot see', [account(CID)], '5555555555'],
    ['a connection with an expired token and no refresh token', [account(CID, { refresh_token: undefined, token_expires_at: NOW - 1 })], CID],
  ])('%s is the injected access error and nothing runs or is metered', async (_label, accounts, customer_id) => {
    const g = gateway({ accounts });
    for (const [toolName, args] of [[API, { entity_type: 'CAMPAIGN', action: 'LIST' }], [API, { entity_type: 'BUDGET', action: 'CREATE' }], [REPORTING, { mode: 'dashboard' }]] as const) {
      const failure = await call(g, toolName, { ...args, ...(customer_id ? { customer_id } : {}) }).catch((e) => e);
      expect(failure).toMatchObject({ status: 403 });
      expect(failure).not.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(g.order).toEqual(['listAccounts', 'listAccounts', 'listAccounts']);
  });

  it.each([
    ['the account currency', { currency: 'JPY' }, 'JPY'],
    ['USD when the account has none', { currency: undefined }, 'USD'],
    ['USD when the currency is empty', { currency: '' }, 'USD'],
  ])('a write is run with %s', async (_label, config, currency) => {
    const g = gateway({ accounts: [account(CID, config)] });
    await call(g, API, { entity_type: 'BUDGET', action: 'CREATE', amount: 50 });
    expect(g.raw.executeWrite).toHaveBeenCalledWith('u1', { entity_type: 'BUDGET', action: 'CREATE', amount: 50, customer_id: CID }, currency);
    expect(g.raw.executeRead).not.toHaveBeenCalled();
  });

  it.each([
    ['a preview', { status: 'PREVIEW', preview_token: 't' }],
    ['a failure with no verdict', { success: false, status: 'FAILED', error: 'rejected' }],
    ['a non-string verdict', { verification: true }],
    ['an empty result', undefined],
  ])('%s is metered as usage and never recorded as a write', async (_label, write) => {
    const g = gateway({ write });
    await call(g, API, { entity_type: 'BUDGET', action: 'UPDATE' });
    expect(g.order).toEqual(['listAccounts', 'executeWrite', 'meter']);
  });

  it('a write with a verdict is recorded before it is metered, with who made it and what it was', async () => {
    const g = gateway({ write: { success: true, verification: 'CONFIRMED', id: 'customers/1/campaigns/9' } });
    await call(g, API, { entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'ENABLED' }, { sessionId: 's1', userAgent: 'ua/1' });
    expect(g.order).toEqual(['listAccounts', 'executeWrite', 'recordWrite', 'meter']);
    expect(g.raw.recordWrite).toHaveBeenCalledWith({
      product: 'zoma', userId: 'u1', toolName: API, authMethod: 'oauth', apiKeyId: undefined, clientId: 'client-1',
      sessionId: 's1', userAgent: 'ua/1', platform: 'google_ads', entityType: 'CAMPAIGN', action: 'UPDATE',
      verification: 'CONFIRMED', objectId: 'customers/1/campaigns/9', writeKind: 'approve',
    });
  });

  it('a verdict with no id is recorded without an object id', async () => {
    const g = gateway({ write: { verification: 'UNCONFIRMED', id: null } });
    await call(g, API, { entity_type: 'KEYWORD', action: 'ADD' });
    expect(g.raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ verification: 'UNCONFIRMED', objectId: undefined, writeKind: 'edit' }));
  });

  it.each([
    ['a failing read', 'executeRead', API, { entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['a failing write', 'executeWrite', API, { entity_type: 'BUDGET', action: 'CREATE' }],
  ] as const)('%s reaches the caller unchanged and is not metered', async (_label, dep, toolName, args) => {
    const g = gateway();
    g.raw[dep].mockRejectedValueOnce(new Error('upstream down') as never);
    await expect(call(g, toolName, args)).rejects.toThrow('upstream down');
    expect(g.raw.meter).not.toHaveBeenCalled();
    expect(g.raw.recordWrite).not.toHaveBeenCalled();
  });

  it('a failing account lookup reaches the caller and nothing runs', async () => {
    const g = gateway();
    g.raw.listAccounts.mockRejectedValueOnce(new Error('accounts unavailable') as never);
    await expect(call(g, API, { entity_type: 'CAMPAIGN', action: 'LIST' })).rejects.toThrow('accounts unavailable');
    expect(g.raw.executeRead).not.toHaveBeenCalled();
    expect(g.raw.meter).not.toHaveBeenCalled();
  });
});

describe('ENG-3460 Google gateway: write kind', () => {
  it.each(['CAMPAIGN', 'AD_GROUP', 'AD', 'ASSET_GROUP'])('enabling a %s is an approval', (entity_type) => {
    expect(googleWriteKind({ entity_type, action: 'UPDATE', status: 'ENABLED' })).toBe('approve');
  });

  it.each(['KEYWORD', 'BUDGET', 'CAMPAIGN_CONVERSION_GOAL', undefined])('enabling a %s is an edit', (entity_type) => {
    expect(googleWriteKind({ entity_type, action: 'UPDATE', status: 'ENABLED' })).toBe('edit');
  });

  it('pausing is a pause for any entity; Meta\'s ACTIVE is not a Google approval', () => {
    for (const entity_type of ['CAMPAIGN', 'KEYWORD']) expect(googleWriteKind({ entity_type, action: 'UPDATE', status: 'PAUSED' })).toBe('pause');
    expect(googleWriteKind({ entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'ACTIVE' })).toBe('edit');
  });

  it('CREATE is a create; the other write actions are edits', () => {
    expect(googleWriteKind({ entity_type: 'CAMPAIGN', action: 'CREATE' })).toBe('create');
    for (const action of ['UPDATE', 'ADD', 'ADD_NEGATIVE', 'REMOVE', 'UPLOAD']) expect([action, googleWriteKind({ entity_type: 'KEYWORD', action })]).toEqual([action, 'edit']);
  });
});
