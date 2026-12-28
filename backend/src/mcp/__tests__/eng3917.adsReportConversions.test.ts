/** ENG-3917: Meta lists Schedule, Contact, Subscribe and a pixel's own events under `conversions`, not `actions`; the report said 0 for them. */
import { runZomaAdsReport } from '../zomaAdsReport';

const OWN = 'offsite_conversion.fb_pixel_custom.Meeting Booked';
const act = (action_type: string, value: string) => ({ action_type, value });
const data = [
  { campaign_id: '1', spend: '10', actions: [act('lead', '3'), act('purchase', '1')], action_values: [act('purchase', '50')], conversions: [act('schedule_total', '5'), act(OWN, '2'), act('lead', '99')] },
  { campaign_id: '2', spend: '30', conversions: [act('schedule_total', '2'), act('lead', '99')] },
];
const fetch = jest.fn();
const report = (args: Record<string, unknown>) =>
  runZomaAdsReport({ config: { access_token: 't' } } as any, '1', args, { fetch, graphBaseUrl: 'https://graph.test' });
const fields = () => new URL(fetch.mock.calls[0][0]).searchParams.get('fields')!.split(',');

beforeEach(() => fetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) }));

it.each([
  ['an event only under conversions', 'schedule_total', [2, 5], 7],
  ["a pixel's own event", OWN, [0, 2], 2],
  ['an event under actions, never added to the other list', 'lead', [0, 3], 3],
  ['an event Meta does not list', 'contact_total', [0, 0], 0],
])('counts %s', async (_name, conversion_event, perRow, total) => {
  const r = await report({ conversion_event });
  expect(r.rows.map((x) => x.conversions)).toEqual(perRow); // highest spend first
  expect(r.totals).toMatchObject({ conversions: total, conversion_value: 50, roas: 1.25 });
  expect(r.conversion_event).toBe(conversion_event);
  expect(fields()).toContain('conversions');
});

it('without conversion_event, asks Meta for the same fields as before and picks from actions', async () => {
  const r = await report({});
  expect(fields()).not.toContain('conversions');
  expect(r).toMatchObject({ conversion_event: 'purchase', totals: { conversions: 1 } });
});

it.each(['', 'Meeting Booked', 'Lead', 'offsite_conversion.fb_pixel_custom.a\nb', 7])('still refuses %j before Meta is asked', async (conversion_event) => {
  await expect(report({ conversion_event })).rejects.toThrow('conversion_event must be a Meta action type');
  expect(fetch).not.toHaveBeenCalled();
});
