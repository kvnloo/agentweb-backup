// ENG-3289: shadow risk classification on event-source connect/disconnect previews (mocked Graph).
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaEventSourceTool, metaEventSourceChangeToCampaignChange, MetaEventSourceDeps } from '../mcp/metaToolkitEventSources';

const NOW = Date.parse('2026-11-11T12:00:00Z');

function graph(shadowClassify?: MetaEventSourceDeps['shadowClassify']) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }, { id: '502', name: 'Second' }] },
    '900/client_product_catalogs': { data: [] },
    'act_111/adspixels': { data: [{ id: '41', name: 'Live', last_fired_time: '2026-11-11T10:00:00Z' }] },
    '501/external_event_sources': { data: [{ id: '41', name: 'Live' }] },
    '502/external_event_sources': { data: [] },
  };
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    const r = nodes[path];
    if (r === undefined) throw Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });
    return r;
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    const ids = JSON.parse(params.external_event_sources);
    const cur = nodes[path].data as any[];
    nodes[path] = { data: method === 'POST' ? [...cur, ...ids.map((id: string) => ({ id }))] : cur.filter((s) => !ids.includes(s.id)) };
    return { success: true };
  });
  const deps: MetaEventSourceDeps = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify };
  return { deps, writeGraph };
}

describe('ENG-3289 event-source shadow risk', () => {
  it('maps connect/disconnect to a reversible conversion_definition change; reads map to null', () => {
    expect(metaEventSourceChangeToCampaignChange('meta_event_source_connect', 'u', 'act_111', { catalogId: '502', pixelId: '41' })).toEqual({
      orgId: 'u', provider: 'meta_ads', objectId: '111:catalog:502', kind: 'conversion_definition', field: 'event_source',
      value: { action: 'connect', pixelId: '41' }, reversible: true,
    });
    expect(metaEventSourceChangeToCampaignChange('meta_event_source_disconnect', 'u', '111', { catalogId: '501', pixelId: '41' })?.value).toEqual({ action: 'disconnect', pixelId: '41' });
    expect(metaEventSourceChangeToCampaignChange('meta_event_source_get_health', 'u', '111', { catalogId: '501', pixelId: '41' })).toBeNull();
  });

  it('classifies once on preview (high, rejected without authorization), not on confirm', async () => {
    const shadow = jest.fn();
    const g = graph(shadow);
    const preview: any = await runMetaEventSourceTool('meta_event_source_connect', 'u', '111', { catalog_id: '502', pixel_id: '41' }, g.deps);
    expect(preview.preview_token).toEqual(expect.any(String));
    expect(shadow).toHaveBeenCalledTimes(1);
    expect(shadow.mock.calls[0][0]).toMatchObject({ kind: 'conversion_definition', objectId: '111:catalog:502' });
    expect(shadow.mock.calls[0][1]).toMatchObject({ risk: 'high', decision: 'reject' });
    const done: any = await runMetaEventSourceTool('meta_event_source_connect', 'u', '111', { catalog_id: '502', pixel_id: '41', confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(done.verification).toBe('CONFIRMED');
    expect(shadow).toHaveBeenCalledTimes(1);
  });

  it('does not classify a NO_CHANGE call', async () => {
    const shadow = jest.fn();
    const g = graph(shadow);
    const out: any = await runMetaEventSourceTool('meta_event_source_connect', 'u', '111', { catalog_id: '501', pixel_id: '41' }, g.deps);
    expect(out.status).toBe('NO_CHANGE');
    expect(shadow).not.toHaveBeenCalled();
  });

  it('a throwing or rejecting shadow never changes the preview', async () => {
    const base: any = await runMetaEventSourceTool('meta_event_source_disconnect', 'u', '111', { catalog_id: '501', pixel_id: '41' }, graph().deps);
    for (const shadow of [jest.fn(() => { throw new Error('boom'); }), jest.fn(() => Promise.reject(new Error('boom')))]) {
      const g = graph(shadow as any);
      const out: any = await runMetaEventSourceTool('meta_event_source_disconnect', 'u', '111', { catalog_id: '501', pixel_id: '41' }, g.deps);
      expect(out).toEqual(base);
      expect(g.writeGraph).not.toHaveBeenCalled();
    }
  });
});
