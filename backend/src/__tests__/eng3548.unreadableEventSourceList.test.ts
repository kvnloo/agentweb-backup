/**
 * ENG-3548: a Meta answer with no list in it is a failed read. After a disconnect it must not count as
 * "the pixel is gone", and before a write it must stop the tool. A real empty list still means empty.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaEventSourceTool, type MetaEventSourceDeps } from '../mcp/metaToolkitEventSources';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const REFUSAL = 'Could not read from Meta: Meta request failed. Nothing was changed.';
const SOURCES = '501/external_event_sources';
const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}], ['null', null], ['an empty body', ''], ['an HTML page', '<html></html>'], ['data as an object', { data: { id: '41' } }],
];

function graph(overrides: Record<string, unknown> = {}) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] },
    '900/client_product_catalogs': { data: [] },
    'act_111/adspixels': { data: [
      { id: '41', name: 'Live', last_fired_time: '2026-12-22T10:00:00Z' },
      { id: '42', name: 'Stale', last_fired_time: '2026-12-01T10:00:00Z' },
    ] },
    [SOURCES]: { data: [{ id: '41', name: 'Live' }] },
    '501/diagnostics': { data: [] },
    ...overrides,
  };
  const writeGraph = jest.fn(async (..._a: any[]): Promise<any> => ({ success: true }));
  const deps: MetaEventSourceDeps = {
    readGraph: jest.fn(async (_u: string, _a: string, path: string) => nodes[path]),
    writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  const run = (name: Parameters<typeof runMetaEventSourceTool>[0], args: any): Promise<any> => runMetaEventSourceTool(name, 'u', '111', args, deps);
  return { nodes, writeGraph, run };
}

/** Preview, then confirm; Meta answers every event source read after the write with `after`. */
async function confirmWith(name: 'meta_event_source_connect' | 'meta_event_source_disconnect', pixelId: string, after: unknown) {
  const g = graph();
  const args = { catalog_id: '501', pixel_id: pixelId };
  const preview = await g.run(name, args);
  expect(preview.status).toBe('PREVIEW');
  g.writeGraph.mockImplementation(async () => { g.nodes[SOURCES] = after; return { success: true }; });
  const out = await g.run(name, { ...args, confirm: true, preview_token: preview.preview_token });
  expect(g.writeGraph).toHaveBeenCalledTimes(1);
  return out;
}

describe.each(UNREADABLE)('ENG-3548 answer without a list: %s', (_label, answer) => {
  it.each([['meta_event_source_disconnect', '41'], ['meta_event_source_connect', '42']] as const)(
    '%s is UNCONFIRMED when the check after it has no list', async (name, pixelId) => {
      expect(await confirmWith(name, pixelId, answer)).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    });

  it.each([['meta_event_source_disconnect', '41'], ['meta_event_source_connect', '42']] as const)(
    '%s refuses and writes nothing when the read before it has no list', async (name, pixelId) => {
      const g = graph({ [SOURCES]: answer });
      await expect(g.run(name, { catalog_id: '501', pixel_id: pixelId })).rejects.toThrow(REFUSAL);
      expect(g.writeGraph).not.toHaveBeenCalled();
    });

  it('meta_event_source_get gives an error, not an empty list', async () => {
    await expect(graph({ [SOURCES]: answer }).run('meta_event_source_get', { catalog_id: '501' })).rejects.toThrow(REFUSAL);
  });

  it('an unreadable pixel list is a failed read, not "not a pixel of this ad account"', async () => {
    await expect(graph({ 'act_111/adspixels': answer }).run('meta_event_source_disconnect', { catalog_id: '501', pixel_id: '41' })).rejects.toThrow(REFUSAL);
  });

  it('health keeps the firing state, with no verdict on the catalogs and no event count', async () => {
    const out = await graph({ [SOURCES]: answer, '42/stats': answer }).run('meta_event_source_get_health', { pixel_id: '42' });
    expect(out).toMatchObject({ state: 'NOT_FIRING', connected_catalogs: null, healthy: null, connected_catalogs_reason: expect.any(String) });
    expect(out).not.toHaveProperty('events_last_24h');
  });
});

describe('ENG-3548 a real list still decides', () => {
  it('an empty list after a disconnect is CONFIRMED', async () => {
    expect(await confirmWith('meta_event_source_disconnect', '41', { data: [] })).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });

  it('a list that still has the pixel after a disconnect is a MISMATCH', async () => {
    expect(await confirmWith('meta_event_source_disconnect', '41', { data: [{ id: '41' }] })).toMatchObject({ success: false, verification: 'MISMATCH' });
  });

  it('meta_event_source_get returns a real empty list', async () => {
    expect(await graph({ [SOURCES]: { data: [] } }).run('meta_event_source_get', { catalog_id: '501' })).toMatchObject({ event_sources: [] });
  });
});
