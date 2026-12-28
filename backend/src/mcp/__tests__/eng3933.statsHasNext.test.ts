/** ENG-3933: Meta names a next page after complete pixel stats. The first answer below has the shape of a real one (2026-12-28). */
import { executeSignalsRead } from '../metaToolkitSignals';

const NEXT = 'https://graph.facebook.com/v25.0/77/stats?access_token=secret&limit=25&after=CUR';
const DATA = [{ start_time: '2026-12-27T21:00:00-0600', aggregation: 'event', data: [{ value: 'PageView', count: 5 }] }];
const PAGED = { data: DATA, paging: { cursors: { after: 'CUR' }, next: NEXT } };
const WINDOW = { aggregation: 'event', start_time: '1796012440', end_time: '1798430400' };

async function run(first: any, nextPage?: any) {
  const stats: any[] = [];
  const get = jest.fn(async (url: string, { params }: any) => {
    if (url.endsWith('/adspixels')) return { data: { data: [{ id: '77' }] } };
    stats.push({ url, params });
    const body = params.after ? nextPage : first;
    if (body instanceof Error) throw body;
    return { data: body };
  });
  const answer: any = await executeSignalsRead('ads_get_dataset_stats', { pixel_id: '77', ...WINDOW }, { accountId: '123', accessToken: 'secret' }, { get } as any);
  return { answer, stats };
}

describe('ENG-3933 ads_get_dataset_stats has_next', () => {
  it('is false when the next page is empty, and that page is asked for with the same window', async () => {
    const { answer, stats } = await run(PAGED, { data: [] });
    expect(answer).toEqual({ data: DATA, paging: { cursors: { after: 'CUR' }, has_next: false, has_previous: false } });
    expect(stats.map((s) => s.params)).toEqual([
      { ...WINDOW, access_token: 'secret' }, { ...WINDOW, after: 'CUR', access_token: 'secret' },
    ]);
    expect(stats[1].url).toBe(stats[0].url);
  });

  it.each([
    ['has rows', { data: DATA }],
    ['is not a list', { error: { message: 'x' } }],
    ['can not be read', Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })],
  ])('stays true when the next page %s, after one look', async (_name, nextPage) => {
    const { answer, stats } = await run(PAGED, nextPage);
    expect(answer).toEqual({ data: DATA, paging: { cursors: { after: 'CUR' }, has_next: true, has_previous: false } });
    expect(JSON.stringify(answer)).not.toContain('secret');
    expect(stats).toHaveLength(2);
  });

  it.each([['with events', DATA], ['without events', []]])('is false without a look when Meta names no next page, %s', async (_name, data) => {
    const { answer, stats } = await run({ data });
    expect(answer.data).toEqual(data);
    expect(answer.paging.has_next).toBe(false);
    expect(stats).toHaveLength(1);
  });

  it('is not claimed for an answer that is not a list', async () => {
    const { answer } = await run({ odd: true });
    expect(answer).toEqual({ odd: true });
  });
});
