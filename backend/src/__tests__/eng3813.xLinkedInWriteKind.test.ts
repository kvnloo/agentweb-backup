/** ENG-3813: the scoreboard counted turning on or pausing an X or LinkedIn campaign as an edit. */
import { buildZomaScoreboard, verifyZomaFirstAds, type ZomaWriteEvent } from '../services/zomaScoreboard';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const write = (platform: string, action: string, extra: Partial<ZomaWriteEvent> = {}): ZomaWriteEvent => ({
  userId: 'u1', ts: new Date(NOW - 86400000).toISOString(), platform, action, entityType: 'CAMPAIGN', verification: 'CONFIRMED', objectId: 'c1', ...extra,
});
const rowFor = async (events: ZomaWriteEvent[]) => (await buildZomaScoreboard({
  listZomaUsers: async () => [{ userId: 'u1', email: 'ann@acme.co' }],
  getUser: async () => undefined,
  listWriteEvents: async () => events,
  now: () => NOW,
})).rows[0];

it.each(['x_ads', 'linkedin_ads'])('%s: ACTIVATE is a go-live approval and PAUSE a pause', async (platform) => {
  const row = await rowFor(['CREATE', 'UPDATE', 'ACTIVATE', 'PAUSE'].map((action) => write(platform, action)));
  expect(row.writes7d).toEqual({ create: 1, edit: 1, pause: 1, approve: 1, total: 4 });
});

it('only approvals the first-ad check can read are waiting for proof', async () => {
  const row = await rowFor([write('x_ads', 'ACTIVATE'), write('linkedin_ads', 'ACTIVATE'), write('google_ads', 'UPDATE', { writeKind: 'approve' })]);
  expect(row.writes7d.approve).toBe(3);
  expect(row.goLiveApprovalsAwaitingProof).toBe(1);
});

it('an ACTIVATE stored without a platform is never checked as a Meta launch', async () => {
  const provider = jest.fn(async () => { throw new Error('no provider read expected'); });
  const recordFirstAd = jest.fn(async () => true);
  const events = [write('meta', 'CREATE'), { ...write('x_ads', 'ACTIVATE'), platform: undefined }];
  const result = await verifyZomaFirstAds({
    listWriteEvents: async () => events, getUser: async () => ({ userId: 'u1', email: 'ann@acme.co' }), now: () => NOW,
    readCampaign: provider, campaignOf: provider, campaignImpressions: provider, recordFirstAd,
  });
  expect(result).toEqual([]);
  expect(provider).not.toHaveBeenCalled();
  expect(recordFirstAd).not.toHaveBeenCalled();
});
