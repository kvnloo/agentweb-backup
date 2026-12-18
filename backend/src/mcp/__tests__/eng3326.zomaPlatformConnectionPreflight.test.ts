/**
 * ENG-3326 (child of ENG-2879): ad-platform connection preflight contract, mock-only.
 *  1. Meta/Google/X x {missing connection, expired/revoked token, missing ads scope, no ad account}.
 *  2. Each failure is a structured, non-throwing result with reason code + remediation.
 *  3. A valid connection with an ad account passes and yields the ad account to proceed with.
 */
import { preflightAdPlatformConnection, REQUIRED_ADS_SCOPES, type AdPlatform } from '../zomaPlatformConnectionPreflight';

const NOW = 1_800_000_000_000;
const PLATFORMS: AdPlatform[] = ['meta', 'google', 'x'];

const valid = (platform: AdPlatform, over: Record<string, unknown> = {}) => ({
  platform,
  account_id: `acct_${platform}`,
  config: {
    access_token: 'tok',
    token_expires_at: NOW + 3_600_000,
    granted_scopes: [...REQUIRED_ADS_SCOPES[platform]],
    ad_account_id: `ad_${platform}`,
    ...over,
  },
});

describe.each(PLATFORMS)('ENG-3326 connection preflight: %s', (platform) => {
  const run = (accounts: unknown) => preflightAdPlatformConnection(platform, accounts, NOW);

  const expectFail = (r: ReturnType<typeof run>, reason: string) => {
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.platform).toBe(platform);
    expect(r.reason).toBe(reason);
    expect(typeof r.remediation).toBe('string');
    expect(r.remediation.length).toBeGreaterThan(10);
  };

  it('missing connection (no rows, or only other platforms)', () => {
    expectFail(run([]), 'missing_connection');
    const other = PLATFORMS.find((p) => p !== platform)!;
    expectFail(run([valid(other)]), 'missing_connection');
  });

  it('expired token without refresh token', () => {
    expectFail(run([valid(platform, { token_expires_at: NOW - 1 })]), 'token_expired');
    expectFail(run([valid(platform, { status: 'expired' })]), 'token_expired');
  });

  it('expired access token with refresh token is still usable', () => {
    expect(run([valid(platform, { token_expires_at: NOW - 1, refresh_token: 'r' })]).ok).toBe(true);
  });

  it('revoked token', () => {
    expectFail(run([valid(platform, { revoked: true })]), 'token_revoked');
    expectFail(run([valid(platform, { access_token: '' })]), 'token_revoked');
  });

  it('missing required ads scope names the missing scopes', () => {
    const r = run([valid(platform, { granted_scopes: ['openid'] })]);
    expectFail(r, 'missing_ads_scope');
    if (!r.ok) expect(r.missingScopes).toEqual(REQUIRED_ADS_SCOPES[platform]);
  });

  it('connected but no ad account', () => {
    expectFail(run([valid(platform, { ad_account_id: undefined })]), 'no_ad_account');
  });

  it('valid connection with an ad account passes', () => {
    expect(run([valid(platform)])).toEqual({ ok: true, platform, adAccountId: `ad_${platform}` });
  });

  it('a valid row wins over a broken sibling row', () => {
    expect(run([valid(platform, { revoked: true }), valid(platform)]).ok).toBe(true);
  });

  it('malformed input fails closed without throwing', () => {
    for (const bad of [null, undefined, 'x', [null], [{ platform, config: null }]]) {
      const r = run(bad);
      expect(r.ok).toBe(false);
    }
  });
});
