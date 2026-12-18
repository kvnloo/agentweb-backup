/**
 * ENG-3307 (ENG-2887.2) — Zoma launch-QA emission contract.
 *   - analytics: signup, ad-platform connect, and first-ad launch emit named PostHog events with
 *     non-empty payloads through the real journeyTracking/journeyMilestones path (fake client)
 *   - error monitoring: provider/sink failures surface as structured, scrubbed zoma_setup lines or
 *     logged warnings, never as a silent success or a thrown request error
 */
import { setJourneyClientForTests, trackJourney, type JourneyClient } from '../services/journeyTracking';
import { logZomaSetup } from '../mcp/zomaSetupLog';

const mockAttr = {
  recordSignupAttribution: jest.fn(),
  touchProduct: jest.fn(),
  advanceZomaStage: jest.fn(),
  markZomaMilestone: jest.fn(),
};
jest.mock('../services/journeyAttribution', () => ({ ...jest.requireActual('../services/journeyAttribution'), journeyAttribution: mockAttr }));

import { noteSignup, zomaMilestone } from '../services/journeyMilestones';

function fakeClient() {
  const c = { capture: jest.fn(), identify: jest.fn(), alias: jest.fn(), flush: jest.fn().mockResolvedValue(undefined), shutdown: jest.fn().mockResolvedValue(undefined) };
  setJourneyClientForTests(c as JourneyClient);
  return c;
}
const captured = (c: ReturnType<typeof fakeClient>) => c.capture.mock.calls.map(([e]) => e);

let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  mockAttr.recordSignupAttribution.mockResolvedValue(true);
  mockAttr.advanceZomaStage.mockResolvedValue(true);
  mockAttr.markZomaMilestone.mockResolvedValue(true);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  setJourneyClientForTests(null);
});

describe('analytics emission across the Zoma launch funnel', () => {
  it('signup emits signed_up with a non-empty payload and advances the zoma stage', async () => {
    const c = fakeClient();
    await expect(noteSignup('u1', { product: 'zoma', path: 'device', client: 'claude', confidence: 'high' } as any)).resolves.toBe(true);
    const ev = captured(c).find((e) => e.event === 'signed_up');
    expect(ev).toMatchObject({ distinctId: 'u1', properties: expect.objectContaining({ product: 'zoma', path: 'device' }) });
    expect(Object.keys(ev.properties).length).toBeGreaterThan(0);
    expect(mockAttr.advanceZomaStage).toHaveBeenCalledWith('u1', 'signed_up');
  });

  it.each(['meta_connected', 'google_connected'] as const)('ad-platform connect emits %s with platform payload', async (event) => {
    const c = fakeClient();
    await zomaMilestone('u1', event, { emit: 'always', requireZoma: true, props: { platform: event.split('_')[0] } });
    expect(captured(c)).toEqual([{ distinctId: 'u1', event, properties: { platform: event.split('_')[0] } }]);
    expect(mockAttr.advanceZomaStage).toHaveBeenCalledWith('u1', 'platform_connected', { requireZoma: true });
    expect(c.identify).toHaveBeenCalledWith({ distinctId: 'u1', properties: { $set: { zomaStage: 'platform_connected' } } });
  });

  it('first-ad launch emits ad_live once with a non-empty payload, not on a repeat', async () => {
    const c = fakeClient();
    await zomaMilestone('u1', 'ad_live', { emit: 'if_advanced', props: { platform: 'meta', verification: 'impressions' } });
    mockAttr.advanceZomaStage.mockResolvedValue(false);
    await zomaMilestone('u1', 'ad_live', { emit: 'if_advanced', props: { platform: 'meta' } });
    const live = captured(c).filter((e) => e.event === 'ad_live');
    expect(live).toHaveLength(1);
    expect(live[0].properties).toEqual({ platform: 'meta', verification: 'impressions' });
  });

  it('a duplicate signup emits nothing (no double-count)', async () => {
    const c = fakeClient();
    mockAttr.recordSignupAttribution.mockResolvedValue(false);
    await expect(noteSignup('u1', { product: 'zoma' } as any)).resolves.toBe(false);
    expect(c.capture).not.toHaveBeenCalled();
  });
});

describe('error monitoring: failures surface, never silently succeed', () => {
  it('a provider failure in a launch step produces a structured, scrubbed zoma_setup line', () => {
    const err = new Error('Meta rejected access_token=EAAB1234567890abcdefghijk and zoma_secretTok');
    const event = logZomaSetup({ deviceId: 'dev-1', userId: 'u1', step: 'launch_ad', outcome: 'error', reason: err });
    expect(event).toMatchObject({ step: 'launch_ad', outcome: 'error', reason: expect.stringContaining('Meta rejected') });
    const line = JSON.parse(logSpy.mock.calls.at(-1)[0]);
    expect(line).toMatchObject({ event: 'zoma_setup', user_id: 'u1', step: 'launch_ad', outcome: 'error', setup_id: expect.stringMatching(/^[0-9a-f]{12}$/) });
    expect(line.reason).not.toMatch(/EAAB|zoma_secretTok|dev-1/);
    expect(JSON.stringify(line)).not.toContain('dev-1');
  });

  it('an attribution store failure is logged as a warning and the funnel event still resolves', async () => {
    const c = fakeClient();
    mockAttr.advanceZomaStage.mockRejectedValue(new Error('DynamoDB throttled'));
    await expect(zomaMilestone('u1', 'meta_connected', { emit: 'always', props: { platform: 'meta' } })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('advance meta_connected'), 'DynamoDB throttled');
    expect(captured(c).map((e) => e.event)).toEqual(['meta_connected']);
  });

  it('an analytics sink failure is logged as a warning, not thrown into the request', async () => {
    const c = fakeClient();
    c.capture.mockImplementation(() => { throw new Error('posthog down'); });
    await expect(trackJourney({ userId: 'u1' }, 'ad_live', { platform: 'google' })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('capture ad_live'), 'posthog down');
  });
});
