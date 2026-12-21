/**
 * ENG-3329 (child of ENG-2883): fresh-account onboarding prerequisites, mock-only.
 *  1. A fresh account with no tokens completes onboarding and lists actionable
 *     prerequisites (missing OAuth, ad account, Page) without crashing or silent success.
 *  2. Expired tokens / missing ads scopes surface structured remediation (not 500s).
 */
import { evaluateZomaOnboarding } from '../zomaOnboardingPrerequisites';
import { REQUIRED_ADS_SCOPES, type AdPlatform } from '../zomaPlatformConnectionPreflight';

const NOW = 1_800_000_000_000;
const row = (platform: AdPlatform, over: Record<string, unknown> = {}) => ({
  platform,
  account_id: `acct_${platform}`,
  config: {
    access_token: 'tok',
    token_expires_at: NOW + 3_600_000,
    granted_scopes: [...REQUIRED_ADS_SCOPES[platform]],
    ad_account_id: `ad_${platform}`,
    ...(platform === 'meta' ? { page_id: 'page_1' } : {}),
    ...over,
  },
});

describe('ENG-3329 Zoma onboarding prerequisites', () => {
  it('fresh account with no connections completes onboarding with missing_connection for every platform', () => {
    const s = evaluateZomaOnboarding([], NOW);
    expect(s.onboardingComplete).toBe(true);
    expect(s.canLaunchAds).toBe(false);
    expect(s.readyPlatforms).toEqual([]);
    expect(s.prerequisites.map((p) => [p.platform, p.reason])).toEqual([
      ['meta', 'missing_connection'],
      ['google', 'missing_connection'],
      ['x', 'missing_connection'],
    ]);
    s.prerequisites.forEach((p) => expect(p.remediation).toMatch(/Connect/));
  });

  it.each([[undefined], [null], ['garbage'], [[null, 1, 'x']]])('malformed input %p never throws or reports ready', (input) => {
    const s = evaluateZomaOnboarding(input, NOW);
    expect(s.canLaunchAds).toBe(false);
    expect(s.prerequisites).toHaveLength(3);
  });

  it('Meta connected with ad account but no Page -> missing_page, not ready', () => {
    const s = evaluateZomaOnboarding([row('meta', { page_id: undefined })], NOW);
    const meta = s.prerequisites.find((p) => p.platform === 'meta');
    expect(meta?.reason).toBe('missing_page');
    expect(meta?.remediation).toMatch(/Page/);
    expect(s.readyPlatforms).not.toContain('meta');
  });

  it('Meta Page via pages array counts', () => {
    const s = evaluateZomaOnboarding([row('meta', { page_id: undefined, pages: [{ id: 'p' }] })], NOW);
    expect(s.readyPlatforms).toEqual(['meta']);
  });

  it('Meta without ad account -> no_ad_account', () => {
    const s = evaluateZomaOnboarding([row('meta', { ad_account_id: undefined })], NOW);
    expect(s.prerequisites.find((p) => p.platform === 'meta')?.reason).toBe('no_ad_account');
  });

  it('expired token and missing scope surface structured remediation', () => {
    const s = evaluateZomaOnboarding(
      [row('meta', { token_expires_at: NOW - 1 }), row('google', { granted_scopes: [] })],
      NOW,
    );
    const meta = s.prerequisites.find((p) => p.platform === 'meta');
    const google = s.prerequisites.find((p) => p.platform === 'google');
    expect(meta).toMatchObject({ reason: 'token_expired' });
    expect(google).toMatchObject({ reason: 'missing_ads_scope', missingScopes: REQUIRED_ADS_SCOPES.google });
    expect(meta?.remediation).toMatch(/Reconnect/);
  });

  it('one ready platform allows launch while others stay listed as prerequisites', () => {
    const s = evaluateZomaOnboarding([row('google')], NOW);
    expect(s.canLaunchAds).toBe(true);
    expect(s.readyPlatforms).toEqual(['google']);
    expect(s.prerequisites.map((p) => p.platform)).toEqual(['meta', 'x']);
  });

  it('all platforms fully connected -> ready, no prerequisites', () => {
    const s = evaluateZomaOnboarding([row('meta'), row('google'), row('x')], NOW);
    expect(s.readyPlatforms).toEqual(['meta', 'google', 'x']);
    expect(s.prerequisites).toEqual([]);
  });
});
