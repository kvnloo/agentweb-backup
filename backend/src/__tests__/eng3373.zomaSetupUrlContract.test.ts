/** SetupLinks owns the paths/codec; URL assembly lives in these device-flow callers. */
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../mcp/oauth/authChallenge', () => ({ getBackendUrl: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => ({}));
jest.mock('../mcp/zomaDeviceStore', () => ({ DynamoZomaDeviceStore: jest.fn() }));
jest.mock('../mcp/zomaAdsExperience', () => ({}));
jest.mock('../services/evaluationPolicy', () => ({}));
jest.mock('../services/journeyTracking', () => ({}));
jest.mock('../services/journeyMilestones', () => ({}));

import { continueInBrowser, resumeInBrowser, type ZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import { makeZomaLinkCodec } from '../mcp/zomaSetupLinks';
import type { ZomaDeviceRecord, ZomaDeviceStore } from '../mcp/zomaDeviceStore';
import type { ZomaReadiness } from '../mcp/zomaOnboarding';

const DEVICE = 'a'.repeat(64);
const NOW = 1_800_000_000_000;
const TOKEN = 'signed+token/with=padding&injected=1#fragment?東京%';

function harness(base = 'https://setup.invalid///') {
  const device: ZomaDeviceRecord = {
    deviceId: DEVICE, userId: 'u-1', userCode: 'BCDFGHJK', pkceVerifier: 'local-verifier',
    status: 'approved', intervalSec: 5, createdAt: new Date(NOW).toISOString(), expiresAt: NOW + 60_000,
  };
  const store: jest.Mocked<ZomaDeviceStore> = {
    createDevice: jest.fn(), getDevice: jest.fn().mockResolvedValue(device), getDeviceIdByUserCode: jest.fn(),
    claimPoll: jest.fn(), resolveDevice: jest.fn(), saveLink: jest.fn().mockResolvedValue(undefined),
    issueToken: jest.fn(), getToken: jest.fn(), revokeToken: jest.fn(), appendEvent: jest.fn().mockResolvedValue(undefined),
  };
  const readiness: ZomaReadiness = {
    ads_experience: 'runs_ads', meta: { ready: true, accounts: [] }, payment: { ready: false },
    google_ads: { available: false, ready: false, accounts: [], writes_enabled: false, reason: 'google_ads_provider_disabled' },
    writes_enabled: false, blocker: null, next_step: 'add_payment',
  };
  const deps: ZomaDeviceFlowDeps = {
    store, now: () => NOW, backendUrl: () => base, readiness: jest.fn().mockResolvedValue(readiness),
    links: { sign: jest.fn().mockReturnValue(TOKEN), verify: jest.fn() },
    mintMetaLink: jest.fn(), mintPaymentLink: jest.fn().mockResolvedValue('https://checkout.invalid/session'),
    ensureClient: jest.fn(), consumeAuthCode: jest.fn(), principalAllowed: jest.fn(),
    verifyMetaState: jest.fn(), finalizeMeta: jest.fn(), connectAdAccounts: jest.fn(),
    getCheckoutSession: jest.fn(), saveAdsExperience: jest.fn(),
  };
  return { deps, store, device, readiness };
}

describe('ENG-3373 setup URL construction and invalid-link fallback', () => {
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it.each(['https://setup.invalid', 'https://setup.invalid/', 'https://setup.invalid///'])
  ('constructs payment return URLs with a single path separator from %s', async (base) => {
    const { deps, store } = harness(base);
    expect(await continueInBrowser(DEVICE, deps)).toEqual({ kind: 'redirect', url: 'https://checkout.invalid/session' });
    expect(deps.links.sign).toHaveBeenCalledWith({ purpose: 'continue', zoma: DEVICE }, 3600);
    const urls = jest.mocked(deps.mintPaymentLink).mock.calls[0][1];
    expect(urls.successUrl).toBe(`https://setup.invalid/api/zoma/done?t=${encodeURIComponent(TOKEN)}&session_id={CHECKOUT_SESSION_ID}`);
    expect(urls.cancelUrl).toBe(`https://setup.invalid/api/zoma/done?t=${encodeURIComponent(TOKEN)}&canceled=1`);
    for (const [raw, keys] of [[urls.successUrl, ['t', 'session_id']], [urls.cancelUrl, ['t', 'canceled']]] as const) {
      const url = new URL(raw);
      expect(url.searchParams.get('t')).toBe(TOKEN);
      expect([...url.searchParams.keys()]).toEqual(keys);
      expect(url.hash).toBe('');
    }
    expect(deps.mintPaymentLink).toHaveBeenCalledWith('u-1', urls);
    expect(store.saveLink).toHaveBeenCalledWith(DEVICE, 'add_payment', 'https://checkout.invalid/session');
  });

  it('offers an encoded continue link on unreadable payment state without creating a checkout', async () => {
    const { deps, readiness, store } = harness();
    readiness.payment.error = 'unavailable';
    const step = await continueInBrowser(DEVICE, deps);
    expect(step).toMatchObject({ kind: 'page', status: 503, retryUrl: `https://setup.invalid/api/zoma/continue?t=${encodeURIComponent(TOKEN)}` });
    if (step.kind !== 'page' || !step.retryUrl) throw new Error('Expected retry page');
    expect([...new URL(step.retryUrl).searchParams.entries()]).toEqual([['t', TOKEN]]);
    expect(deps.mintPaymentLink).not.toHaveBeenCalled();
    expect(store.saveLink).not.toHaveBeenCalled();
  });

  it('reuses a cached checkout without signing another token or minting another URL', async () => {
    const { deps, device, store } = harness();
    device.links = { add_payment: 'https://checkout.invalid/cached' };
    expect(await continueInBrowser(DEVICE, deps)).toEqual({ kind: 'redirect', url: device.links.add_payment });
    expect(deps.links.sign).not.toHaveBeenCalled();
    expect(deps.mintPaymentLink).not.toHaveBeenCalled();
    expect(store.saveLink).not.toHaveBeenCalled();
  });

  it.each([undefined, null, '', {}, ['token'], 'not.a.jwt'])('invalid continue token %j returns a page before store/provider access', async (token) => {
    const { deps, store } = harness();
    deps.links = makeZomaLinkCodec(() => 'eng3373-test-secret');
    expect(await resumeInBrowser(token, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(store.getDevice).not.toHaveBeenCalled();
    expect(deps.readiness).not.toHaveBeenCalled();
    expect(deps.mintMetaLink).not.toHaveBeenCalled();
    expect(deps.mintPaymentLink).not.toHaveBeenCalled();
  });

  it.each(['missing', 'expired', 'unbound', 'denied'] as const)('a valid signature cannot revive a %s device', async (kind) => {
    const { deps, device, store } = harness();
    if (kind === 'missing') store.getDevice.mockResolvedValue(null);
    if (kind === 'expired') device.expiresAt = NOW;
    if (kind === 'unbound') delete device.userId;
    if (kind === 'denied') device.status = 'denied';
    deps.links = makeZomaLinkCodec(() => 'eng3373-test-secret');
    const token = deps.links.sign({ purpose: 'continue', zoma: DEVICE }, 60);
    expect(await resumeInBrowser(token, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(store.getDevice).toHaveBeenCalledWith(DEVICE);
    expect(deps.readiness).not.toHaveBeenCalled();
    expect(deps.mintPaymentLink).not.toHaveBeenCalled();
  });
});
