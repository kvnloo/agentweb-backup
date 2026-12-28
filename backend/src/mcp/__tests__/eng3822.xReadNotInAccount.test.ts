/** ENG-3822: X answers for a campaign or line item that isn't in the account as for an empty one, and Zoma passed that on. */
import { executeXAdsRead } from '../xAdsToolkitManifest';

const ROWS: Record<string, unknown[]> = {
  campaigns: [{ id: 'c1' }], line_items: [{ id: 'l1', campaign_id: 'c1' }], promoted_tweets: [{ id: 'p1', line_item_id: 'l1' }],
};
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
const idsIn = (url: URL, field: string) => String(url.searchParams.get(field)).split(',');

/** An X account with campaign c1, its line item l1 and one promoted post, plus the deleted c2 and l2. */
async function run(args: Record<string, unknown>, lookup?: { status: number; body: unknown }) {
  const lookups: URL[] = [];
  const fetchImpl = async (raw: string) => {
    const url = new URL(raw);
    const list = String(url.pathname.split('/').pop());
    if (url.pathname.includes('/stats/')) {
      return reply(200, { data: idsIn(url, 'entity_ids').map((id) => ({ id, id_data: [{ metrics: { clicks: /1$/.test(id) ? [0] : null } }] })) });
    }
    if (url.searchParams.get('with_deleted') !== 'true') return reply(200, { data: ROWS[list] });
    lookups.push(url);
    if (lookup) return reply(lookup.status, lookup.body);
    expect(url.searchParams.get('with_draft')).toBe('true');
    const asked = idsIn(url, list === 'campaigns' ? 'campaign_ids' : 'line_item_ids');
    return reply(200, { data: asked.filter((id) => /2$/.test(id)).map((id) => ({ id, deleted: true })) });
  };
  const session = { accountId: 'acc1', credentials: { consumerKey: 'k', consumerSecret: 's', token: 't', tokenSecret: 'ts' }, fetchImpl };
  return { answer: (await executeXAdsRead(args, session as any)) as any, lookups };
}
const stats = (entity: string, entity_ids: string[]) => ({ action: 'GET_STATS', entity, entity_ids, start_date: '2026-12-01', end_date: '2026-12-02' });

const reads: Array<[string, (ids: string[]) => Record<string, unknown>, string, string]> = [
  ['LIST_CAMPAIGNS', (campaign_ids) => ({ action: 'LIST_CAMPAIGNS', campaign_ids }), 'campaign', 'c'],
  ['LIST_LINE_ITEMS by campaign', (campaign_ids) => ({ action: 'LIST_LINE_ITEMS', campaign_ids }), 'campaign', 'c'],
  ['LIST_LINE_ITEMS by line item', (line_item_ids) => ({ action: 'LIST_LINE_ITEMS', line_item_ids }), 'line item', 'l'],
  ['LIST_PROMOTED_TWEETS', (line_item_ids) => ({ action: 'LIST_PROMOTED_TWEETS', line_item_ids }), 'line item', 'l'],
  ['GET_STATS of campaigns', (ids) => stats('CAMPAIGN', ids), 'campaign', 'c'],
  ['GET_STATS of line items', (ids) => stats('LINE_ITEM', ids), 'line item', 'l'],
];

describe.each(reads)('%s', (_name, read, noun, c) => {
  const field = `${noun.replace(' ', '_')}_ids_not_in_account`;

  it('names the id that is not in the account and keeps the rows of the others', async () => {
    const { answer, lookups } = await run(read([`${c}1`, `${c}2`, `${c}9`]));
    expect(answer).toMatchObject({ success: true, [field]: [`${c}9`], note: `${noun} ${c}9 was not found on X Ads account acc1.` });
    expect(answer.data.length).toBeGreaterThan(0);
    expect(lookups).toHaveLength(1);
  });

  it('does not call a deleted one missing', async () => {
    const { answer } = await run(read([`${c}1`, `${c}2`]));
    expect(answer).not.toHaveProperty(field);
    expect(answer).not.toHaveProperty('note');
  });

  it('asks X nothing more when every id has a row', async () => {
    expect((await run(read([`${c}1`]))).lookups).toHaveLength(0);
  });

  it('never calls an id missing when the lookup failed or was cut off', async () => {
    await expect(run(read([`${c}9`]), { status: 503, body: {} })).rejects.toThrow('X Ads API 503');
    const { answer } = await run(read([`${c}9`]), { status: 200, body: { data: [], next_cursor: 'more' } });
    expect(answer).not.toHaveProperty(field);
  });
});

it('a read without ids, and stats of another entity, ask X nothing more', async () => {
  expect((await run({ action: 'LIST_CAMPAIGNS' })).lookups).toHaveLength(0);
  expect((await run(stats('PROMOTED_TWEET', ['p9']))).lookups).toHaveLength(0);
});
