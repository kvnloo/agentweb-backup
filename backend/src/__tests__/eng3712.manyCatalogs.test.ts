/**
 * ENG-3712: three reads ask Meta about every catalog of the business. They read 5 at a time, and stop starting new ones
 * after 30 seconds. What was not checked must not look like "not connected".
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';
import { CATALOG_READS_MS, readForEach } from '../mcp/metaToolkitPaging';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const PIXEL = '41';
const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1001 + i));

/** `count` catalogs. The pixel is connected to `connectedTo`; each read of one catalog takes `readMs` on the clock. */
function business({ count, connectedTo = [], readMs = 0, morePages = false, refuse }: {
  count: number; connectedTo?: string[]; readMs?: number; morePages?: boolean; refuse?: string;
}) {
  let clock = NOW;
  let running = 0;
  const seen = { most: 0, checked: [] as string[] };
  const readGraph = jest.fn(async (_u: string, _a: string, path: string): Promise<any> => {
    if (path === 'act_111') return { business: { id: '900' } };
    // A next page without a cursor can't be followed, so the list stays incomplete.
    if (path === '900/owned_product_catalogs') return { data: ids(count).map((id) => ({ id, name: `C${id}`, product_count: 2 })), ...(morePages ? { paging: { next: 'x' } } : {}) };
    if (path === '900/client_product_catalogs') return { data: [] };
    if (path === 'act_111/adspixels') return { data: [{ id: PIXEL, name: 'Live', last_fired_time: '2026-12-25T11:00:00Z' }] };
    const id = path.split('/')[0];
    seen.checked.push(id);
    running += 1;
    seen.most = Math.max(seen.most, running);
    // Later catalogs of a batch answer first, so an answer in order is not luck.
    await new Promise((done) => setTimeout(done, 5 - (Number(id) % 5)));
    running -= 1;
    clock += readMs;
    if (id === refuse) throw new Error('Meta said no');
    return { data: connectedTo.includes(id) ? [{ id: PIXEL }] : [] };
  });
  const deps: any = { readGraph, now: () => clock, secret: () => 's', consumedTokens: new Map(), tokenOutcomes: new Map() };
  return {
    seen,
    catalogs: (): Promise<any> => runMetaEventSourceTool('meta_event_source_get_catalogs', 'u', '111', { pixel_id: PIXEL }, deps),
    health: (): Promise<any> => runMetaEventSourceTool('meta_event_source_get_health', 'u', '111', { pixel_id: PIXEL }, deps),
    eligible: (): Promise<any> => runMetaCatalogTool('meta_list_dpa_eligible_catalogs', 'u', '111', {}, deps),
  };
}

const TOOLS = ['catalogs', 'health', 'eligible'] as const;

describe('ENG-3712 a business with many catalogs', () => {
  it.each(TOOLS)('%s checks every catalog, 5 at a time', async (tool) => {
    const b = business({ count: 23 });
    const out = await b[tool]();
    expect(b.seen.checked).toEqual(ids(23));
    expect(b.seen.most).toBe(5);
    expect(out).not.toHaveProperty('truncated');
    expect(out).not.toHaveProperty('note');
  });

  it('keeps the order of the catalogs', async () => {
    const connectedTo = ['1001', '1004', '1012'];
    expect((await business({ count: 12, connectedTo }).catalogs()).catalogs)
      .toEqual(connectedTo.map((id) => ({ catalog_id: id, name: `C${id}` })));
    const { eligible, ineligible } = await business({ count: 12, connectedTo }).eligible();
    expect(eligible.map((c: any) => c.catalog_id)).toEqual(connectedTo);
    expect(ineligible.map((c: any) => c.catalog_id)).toEqual(ids(12).filter((id) => !connectedTo.includes(id)));
  });

  it.each(TOOLS)('%s starts no new catalog when the time is up, and says how many it checked', async (tool) => {
    const b = business({ count: 200, connectedTo: ['1002'], readMs: 3_000 });
    const out = await b[tool]();
    const checked = b.seen.checked.length;
    expect(checked).toBeGreaterThanOrEqual(10);
    expect(checked).toBeLessThan(20);
    expect(out.truncated).toBe(true);
    expect(tool === 'health' ? out.connected_catalogs_reason : out.note).toBe(`Only the first ${checked} catalogs were checked.`);
  });

  it('health gives no verdict when the time ran out before a connected catalog was found', async () => {
    expect(await business({ count: 200, connectedTo: ['1199'], readMs: 3_000 }).health())
      .toMatchObject({ state: 'ACTIVE', connected_catalogs: null, healthy: null, truncated: true });
  });

  it('health is still healthy when a connected catalog was found in time', async () => {
    expect(await business({ count: 200, connectedTo: ['1002'], readMs: 3_000 }).health())
      .toMatchObject({ connected_catalogs: [{ catalog_id: '1002', name: 'C1002' }], healthy: true, truncated: true });
  });

  it.each(TOOLS)('%s says so when the list of catalogs itself is not complete', async (tool) => {
    expect(await business({ count: 3, morePages: true })[tool]()).toMatchObject({ truncated: true });
  });

  it('a refused read is still an error, and stops the rest', async () => {
    for (const tool of ['catalogs', 'eligible'] as const) {
      const b = business({ count: 60, refuse: '1003' });
      await expect(b[tool]()).rejects.toThrow('Meta said no');
      await new Promise((done) => setTimeout(done, 30));
      expect(b.seen.checked.length).toBeLessThan(15);
    }
    expect(await business({ count: 60, refuse: '1003' }).health())
      .toMatchObject({ connected_catalogs: null, healthy: null, connected_catalogs_reason: expect.stringContaining('Meta said no') });
  });

  it('readForEach with nothing to read is complete', async () => {
    expect(await readForEach([], async () => 1)).toEqual({ results: [], complete: true });
    expect(CATALOG_READS_MS).toBeLessThan(60_000);
  });
});
