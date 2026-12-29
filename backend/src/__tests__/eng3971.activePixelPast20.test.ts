/**
 * ENG-3971: for a catalog without a pixel, Zoma names the account's active pixels. It looked at the first 20 Meta lists
 * only, so with an active one further down it said that no pixel fired in the last 24 hours.
 */
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';

const NOW = Date.parse('2027-01-15T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

async function recommend(pixels: any[], eventsOf: Record<string, number> = {}) {
  const statsReads: string[] = [];
  const readGraph = async (_u: string, _a: string, path: string): Promise<any> => {
    if (path === 'act_123') return { business: { id: '42' } };
    if (path === '42/owned_product_catalogs') return { data: [{ id: '501', name: 'Shoes', product_count: 3 }] };
    if (path === 'act_123/adspixels') return { data: pixels };
    if (path.endsWith('/stats')) {
      const id = path.split('/')[0];
      statsReads.push(id);
      return { data: eventsOf[id] ? [{ data: [{ value: 'PageView', count: eventsOf[id] }] }] : [] };
    }
    return { data: [] };
  };
  const answer: any = await runMetaEventSourceTool('meta_event_source_get_recommendations', 'u1', '123', { catalog_id: '501' }, {
    readGraph, now: () => NOW, secret: () => 'test-secret', consumedTokens: new Map(), tokenOutcomes: new Map(),
  } as any);
  return { message: answer.recommendations[0].message as string, checked: new Set(statsReads) };
}

/** 24 pixels that last fired 30 to 53 days ago. */
const stale = Array.from({ length: 24 }, (_, i) => ({ id: String(100 + i), last_fired_time: daysAgo(30 + i) }));

describe('ENG-3971 active pixels of an account with more than 20', () => {
  it('names the 25th pixel, which fired an hour ago', async () => {
    const { message } = await recommend([...stale, { id: '900', last_fired_time: daysAgo(1 / 24) }]);
    expect(message).toBe('No event source is connected. Connect an active pixel of this account (900) with meta_event_source_connect.');
  });

  it('names it too when Meta gives the time in seconds', async () => {
    const { message } = await recommend([...stale, { id: '900', last_fired_time: NOW / 1000 - 3600 }]);
    expect(message).toContain('(900)');
  });

  it('checks the events of the 20 that fired last, wherever Meta lists them', async () => {
    const { message, checked } = await recommend([{ id: '800' }, ...[...stale].reverse()], { 100: 7 });
    expect(message).toContain('(100)');
    expect([...checked].sort()).toEqual(stale.slice(0, 20).map((p) => p.id));
  });

  it('an unavailable pixel takes no place and is not named', async () => {
    const gone = Array.from({ length: 20 }, (_, i) => ({ id: String(300 + i), last_fired_time: daysAgo(0.1), is_unavailable: true }));
    const { message } = await recommend([...gone, ...stale], { 100: 7 });
    expect(message).toContain('(100)');
  });

  it('still says so when no pixel fired', async () => {
    expect((await recommend(stale)).message).toBe('No event source is connected, and this account has no pixel that fired in the last 24 hours.');
  });
});
