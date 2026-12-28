/**
 * ENG-3728: Meta can repeat the access token in an error ("Malformed access token EAAB..."). Three Zoma tools put that text
 * into an answer that counts as a success, where the gateway doesn't cut it out. The third, a lifecycle change that threw
 * but reads back as done, is in eng3462.metaLifecycleWriteSurface.contract.test.ts.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';

const ERROR = new Error('Malformed access token EAASECRETabcdefghijklmnop22');
const SAFE = 'Malformed access token [redacted]';
const NAME = 'EAABlackFriday2026Retargeting';

/** The pixel's health read, with Meta refusing `failing`. */
const health = (failing: string): Promise<any> => runMetaEventSourceTool('meta_event_source_get_health', 'u', '111', { pixel_id: '41' }, {
  readGraph: async (_u: string, _a: string, path: string) => {
    if (path === failing) throw ERROR;
    if (path === 'act_111') return { business: { id: '900' } };
    if (path === 'act_111/adspixels') return { data: [{ id: '41', name: NAME, last_fired_time: '2026-12-25T11:00:00Z' }] };
    if (path === '900/owned_product_catalogs') return { data: [{ id: '1001', name: 'C', product_count: 2 }] };
    return { data: [] };
  },
  now: () => Date.parse('2026-12-25T12:00:00Z'), secret: () => 's', consumedTokens: new Map(), tokenOutcomes: new Map(),
} as any);

describe("ENG-3728 a token in Meta's error text", () => {
  it('is cut out of the note about Pages that could not be read', async () => {
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, {
      readGraph: async () => ({ data: [] }), readGrantedPages: async () => { throw ERROR; },
    } as any);
    expect(out.note).toContain(`lookup failed (${SAFE})`);
  });

  it.each(['act_111', '1001/external_event_sources'])("is cut out of a pixel's health when %s fails, and names stay", async (failing) => {
    const out = await health(failing);
    expect(out.connected_catalogs_reason).toContain(SAFE);
    expect(JSON.stringify(out)).not.toContain('EAASECRET');
    expect(JSON.stringify(out)).toContain(NAME);
  });
});
