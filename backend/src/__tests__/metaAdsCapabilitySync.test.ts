/**
 * ENG-1158 — reconcile recorded Meta Ads capability against Meta's own answer.
 *
 * Two gaps this closes, both found by reading the live record for account
 * 922903076601160 rather than the code:
 *
 *  - RECOVERY. `ads_scope_revoked_at` was only ever cleared by our own OAuth
 *    reconnect (which replaces the config wholesale). An owner who re-granted
 *    the Ads permission out of band — on Meta's Business Integrations page,
 *    which is a normal thing to do — stayed locked out indefinitely: the
 *    pre-flight gate refuses locally in ~100ms and nothing re-reads the grant.
 *
 *  - PROACTIVE DETECTION. Scope loss was only noticed when a run happened to
 *    attempt a Meta read. A paused schedule, or none at all, meant silence.
 *
 * Capability is settled by ATTEMPTING an ads read, never by reading scopes. Two
 * independent grants must line up — the user granting our app `ads_read`, and
 * the ad account's owner granting that user access to that ad account — and a
 * token's scopes only show the first. Verified live: production account
 * 922903076601160 reports `ads_read` granted via /me/permissions while the same
 * token is refused by the ad account itself. Reconciling on scopes would have
 * declared the reported account healthy and cleared the refusal protecting it.
 *
 * The asymmetry that governs every case below: Meta's answer is authoritative
 * only when we actually get one. Anything that is not a clear yes or a clear
 * ads-scope refusal is 'unknown', and acting on it would revoke working
 * connections during a Meta outage.
 */

const mockProbeAdsAccountAccess = jest.fn();
const mockClassifyAdsRefusalTier = jest.fn().mockResolvedValue('unknown');
// Rejects by default, matching the pre-ENG-2232 behaviour of an unmocked
// Page lookup — no write from the Page-access block unless a test opts in, so
// existing ads-scope tests (and their `mock.calls[0]` assumptions) are
// unaffected.
const mockGetPageAccess = jest.fn().mockRejectedValue(new Error('getPageAccess not stubbed for this test'));
// ENG-2232: defaults to [] (a successful "no existing ads" answer) — the
// wrong-Page cross-check is a no-op unless a test explicitly opts in, so
// pre-existing Page-lookup-only assertions are unaffected.
const mockGetExistingAdPageIds = jest.fn().mockResolvedValue([]);
jest.mock('../services/metaService', () => ({
  metaService: {
    probeAdsAccountAccess: (...args: any[]) => mockProbeAdsAccountAccess(...args),
    classifyAdsRefusalTier: (...args: any[]) => mockClassifyAdsRefusalTier(...args),
    getPageAccess: (...args: any[]) => mockGetPageAccess(...args),
    getExistingAdPageIds: (...args: any[]) => mockGetExistingAdPageIds(...args),
  },
}));

const mockUpdateAccountConfig = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/connectedAccountsDb', () => {
  const actual = jest.requireActual('../services/connectedAccountsDb');
  return {
    ...actual,
    updateAccountConfig: (...args: any[]) => mockUpdateAccountConfig(...args),
  };
});

import { syncMetaAdsCapability } from '../services/metaAdsCapabilitySync';
import { getMetaAdsScopeState, describeMetaAdsCapability } from '../utils/metaAdsScope';

const AD_ACCOUNT_ID = '922903076601160';

const metaAccount = (config: Record<string, any>) =>
  ({
    platform: 'meta',
    account_id: AD_ACCOUNT_ID,
    account_name: 'AgentWeb',
    config: {
      account_type: 'ad_account',
      ad_account_id: AD_ACCOUNT_ID,
      access_token: 'EAA-token',
      token_expires_at: Date.now() + 86_400_000,
      ...config,
    },
  }) as any;

/** The exact production state this ticket was filed about. */
const latchedAccount = () =>
  metaAccount({ granted_scopes: [], ads_scope_revoked_at: '2026-07-31T07:00:21.688Z' });

/**
 * updateAccountConfig's 4th arg is now either a plain object or a function of
 * the freshly-read config (Greptile P1: a CAS retry must recompute a derived
 * update from what it actually reads, not reapply a stale precomputed one).
 * Resolves either form against `freshConfig` the way the real CAS loop would.
 */
const resolveMutation = (call: any[], freshConfig: Record<string, any>) => {
  const [, , , configUpdates, options] = call;
  if (typeof configUpdates === 'function') {
    return configUpdates(freshConfig);
  }
  return { updates: configUpdates, unset: options?.unset };
};

describe('syncMetaAdsCapability (ENG-1158)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdateAccountConfig.mockResolvedValue(undefined);
    mockClassifyAdsRefusalTier.mockResolvedValue('unknown');
  });

  describe('ENG-3247 — stale connect-time permissions-check error', () => {
    const failedConnect = () =>
      metaAccount({ granted_scopes: ['ads_read', 'ads_management'], meta_oauth_health_error: 'Meta /me/permissions timed out' });

    it('a healthy sweep clears meta_oauth_health_error and the account reads ads-capable', async () => {
      const account = failedConnect();
      expect(describeMetaAdsCapability(account).ads_capable).toBe(false);
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const configSnapshot = { ...account.config };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('recovered');
      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toContain('meta_oauth_health_error');
      expect(account.config.meta_oauth_health_error).toBeUndefined();
      expect(describeMetaAdsCapability(account).ads_capable).not.toBe(false);
    });

    it('does not clear a health error recorded by a newer reconnect (different token)', async () => {
      const account = failedConnect();
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const fresh = { ...account.config, access_token: 'EAA-newer-token' };

      await syncMetaAdsCapability(account, 'user1');

      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], fresh);
      expect(unset).not.toContain('meta_oauth_health_error');
    });

    it.each(['unknown', 'denied'])('keeps the error when the sweep probe is %s', async (answer) => {
      const account = failedConnect();
      mockProbeAdsAccountAccess.mockResolvedValue(answer);

      await syncMetaAdsCapability(account, 'user1');

      for (const call of mockUpdateAccountConfig.mock.calls) {
        const { unset } = resolveMutation(call, { ...account.config, meta_oauth_health_error: 'x' });
        expect(unset || []).not.toContain('meta_oauth_health_error');
      }
      expect(describeMetaAdsCapability(account).ads_capable).toBe(false);
    });
  });

  describe('recovery — the owner re-granted the permission outside our OAuth flow', () => {
    it('retracts the revocation when the ad account actually serves a read', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = latchedAccount();
      const configSnapshot = { ...account.config };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('recovered');
      const { updates, unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toEqual(
        expect.arrayContaining(['ads_scope_revoked_at', 'granted_scopes'])
      );
      // Nothing is asserted about the grant itself: we proved the read works,
      // not what the user granted. Writing an ads scope here would fabricate
      // provenance for a field that means "what Meta told us".
      expect(updates.granted_scopes).toBeUndefined();
    });

    it('probes the ad account, not the token scopes', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');

      await syncMetaAdsCapability(latchedAccount(), 'user1');

      expect(mockProbeAdsAccountAccess).toHaveBeenCalledWith('EAA-token', AD_ACCOUNT_ID);
    });

    it('leaves the account genuinely usable again, not merely re-labelled', async () => {
      // The end state is what matters: the pre-flight gate must stop refusing.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = latchedAccount();

      await syncMetaAdsCapability(account, 'user1');

      expect(getMetaAdsScopeState(account.config)).not.toBe('missing');
    });

    /**
     * The realistic post-revocation shape, and the one the fixtures missed. A
     * revocation NARROWS granted_scopes rather than emptying it, so a recovered
     * account is left holding e.g. ['pages_show_list'] — and getMetaAdsScopeState
     * reads a non-empty grant with no ads scope as a proven 'missing', its final
     * fallthrough. Clearing only the markers therefore leaves the gate refusing
     * and the row disconnected: recovery that does not recover.
     */
    it('recovers an account whose grant was narrowed by an earlier revocation', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = metaAccount({
        granted_scopes: ['pages_show_list', 'pages_read_engagement', 'public_profile'],
        ads_scope_revoked_at: '2026-07-31T07:00:21.688Z',
      });

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('recovered');
      expect(getMetaAdsScopeState(account.config)).not.toBe('missing');
    });

    it('drops the narrowed grant rather than leaving a value we derived', async () => {
      // What remains is our own subtraction, not anything Meta reported, so it
      // cannot be trusted as a grant record. Absent reads as 'unknown', which is
      // the honest answer: we proved the read works, not what was granted.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = metaAccount({
        granted_scopes: ['pages_show_list'],
        ads_scope_revoked_at: '2026-07-31T07:00:21.688Z',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toContain('granted_scopes');
      expect(account.config.granted_scopes).toBeUndefined();
    });

    it('clears the recorded tier along with the refusal it retracts', async () => {
      // A stale 'asset' tier surviving a recovery would keep pointing an owner
      // at Business Manager for a connection that is fully healthy again.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = metaAccount({
        granted_scopes: [],
        ads_scope_revoked_at: '2026-07-31T07:00:21.688Z',
        ads_scope_tier: 'asset',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toContain('ads_scope_tier');
      expect(account.config.ads_scope_tier).toBeUndefined();
    });

    it('reports a cleared suspicion as unchanged, not as a recovery', async () => {
      // Nothing user-visible was ever wrong, so counting it as a recovery would
      // make a transient blip read in monitoring as a customer outage resolved.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('unchanged');
      expect(account.config.ads_scope_denied_seen_at).toBeUndefined();
    });

    it('does not write when a capable account is already recorded as capable', async () => {
      // The overwhelmingly common case every 12 hours. It must be a no-op.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');

      const result = await syncMetaAdsCapability(metaAccount({ granted_scopes: ['ads_read'] }), 'user1');

      expect(result.outcome).toBe('unchanged');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });
  });

  /**
   * A single denied probe is weak evidence. Meta returns the ads refusal for
   * transient reasons too — Business Manager permission changes take time to
   * propagate — and acting on one observation means stripping a working
   * customer's grant and emailing them about an outage that already ended.
   *
   * Two consecutive denials, a sweep apart, is strong evidence. The cost of
   * waiting is 12 more hours on a problem that had already run for 13 days
   * unnoticed; the cost of being wrong is a broken connection and a false alarm.
   */
  describe('a first denial is suspected, not acted on', () => {
    it('records the suspicion without stripping the grant or alerting', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({ granted_scopes: ['ads_read', 'pages_show_list'] });
      const configSnapshot = { ...account.config };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('suspected');
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(typeof updates.ads_scope_denied_seen_at).toBe('string');
      expect(updates.granted_scopes).toBeUndefined();
      expect(updates.ads_scope_revoked_at).toBeUndefined();
      // The connection keeps working in the meantime.
      expect(getMetaAdsScopeState(account.config)).not.toBe('missing');
    });

    /**
     * Greptile P1 follow-up (2nd round): the suspicion write is not exempt
     * from the probedAt guard either. Without it, a suspicion delayed past a
     * concurrent recovery could still land afterward, sit unmarked as stale,
     * and let a later UNRELATED denial read it as "already suspected" —
     * skipping the two-strike wait and false-confirming a revocation the
     * recovery had already disproved.
     */
    it('does not record a suspicion that a newer recovery has already superseded', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({ granted_scopes: ['ads_read', 'pages_show_list'] });
      const configSnapshot = { ...account.config };

      const newerFreshConfig = {
        ...configSnapshot,
        ads_capability_probed_at: '3000-01-01T00:00:00.000Z',
      };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('suspected'); // decided from the (stale) outer read
      const { updates, unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], newerFreshConfig);
      // But the actual persisted write, seeing the newer signal on its own
      // fresh read, must refuse to record the now-superseded suspicion.
      expect(updates).toEqual({});
      expect(unset).toEqual([]);
    });

    it('acts on the second consecutive denial', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('revoked');
      expect(getMetaAdsScopeState(account.config)).toBe('missing');
    });

    it('classifies and records which grant is actually missing on confirmation', async () => {
      // Production shape: the app-level scope is still confirmed present at
      // debug_token, so the gap is on the ad account, not the OAuth connection.
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('asset');
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(mockClassifyAdsRefusalTier).toHaveBeenCalledWith('EAA-token');
      expect(account.config.ads_scope_tier).toBe('asset');
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates.ads_scope_tier).toBe('asset');
    });

    it('does not assert a tier it could not determine', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('unknown');
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(account.config.ads_scope_tier).toBeUndefined();
      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toContain('ads_scope_tier');
    });

    it('forgets the suspicion as soon as one probe succeeds', async () => {
      // Otherwise a denial today and an unrelated one next month would combine
      // into a "confirmed" outage that never actually persisted.
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(unset).toContain('ads_scope_denied_seen_at');
      expect(account.config.ads_scope_denied_seen_at).toBeUndefined();
    });

    it('is a no-op when the refusal is already on record and the tier is unchanged', async () => {
      // An account the agent path already caught is already reported as
      // degraded by every surface; there is nothing left to record.
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('asset');

      const result = await syncMetaAdsCapability(
        metaAccount({
          granted_scopes: [],
          ads_scope_revoked_at: '2026-07-31T07:00:21.688Z',
          ads_scope_tier: 'asset',
        }),
        'user1'
      );

      expect(result.outcome).toBe('unchanged');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    /**
     * The account production 922903076601160 was actually found in: latched
     * 'missing' since before tier classification shipped. The confirm-branch
     * above is the only place tier is ever computed, and an already-'missing'
     * account never reaches it again through the normal suspect-then-confirm
     * path while it stays denied — without this backfill, it would carry the
     * generic OAuth-tier message forever, the exact account this whole
     * feature was built for never actually benefiting from it.
     */
    it('backfills the tier for an account latched before tier classification existed', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('asset');
      const account = latchedAccount(); // no ads_scope_tier — the real production shape
      const configSnapshot = { ...account.config };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('unchanged'); // nothing user-visible changes...
      expect(mockClassifyAdsRefusalTier).toHaveBeenCalledWith('EAA-token');
      // ...but the write it would make on a real (non-mocked) CAS loop carries
      // the now-known tier. The mock here doesn't invoke the closure, so the
      // local mirror (`applied`-gated) correctly stays untouched — assert on
      // what the write itself would do, not on the local side effect.
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates.ads_scope_tier).toBe('asset');
    });

    it('rejects the tier write when a concurrent writer recorded a newer signal', async () => {
      // Greptile P1: the guard inside the write must actually gate the write,
      // not just be decorative — a fresh read carrying a newer probe must
      // produce a true no-op, which the outer code then must not misreport as
      // an applied change.
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('asset');
      const account = latchedAccount();
      const concurrentlyWonConfig = {
        ...account.config,
        ads_scope_tier: 'oauth',
        ads_capability_probed_at: '3000-01-01T00:00:00.000Z',
      };

      await syncMetaAdsCapability(account, 'user1');

      const { updates, unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], concurrentlyWonConfig);
      expect(updates).toEqual({});
      expect(unset).toEqual([]);
    });

    /**
     * Greptile P1 (2nd round): the closure is invoked once per CAS retry
     * attempt, not once total. A stale `applied = true` from an earlier
     * attempt that then lost its own write race must not survive into the
     * later attempt whose write actually lands — simulated here by having
     * the mock invoke the captured closure twice, mirroring what the real
     * CAS loop in connectedAccountsDb.ts does on a conflict-then-retry.
     */
    it('does not report success from a stale earlier attempt when the retry that lands is a no-op', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('asset');
      const account = latchedAccount();

      mockUpdateAccountConfig.mockImplementationOnce((_u, _p, _a, configUpdates) => {
        // Attempt 1: guard passes, would have applied — but its own write
        // loses the race (simulated by just discarding the result and
        // retrying, exactly like a ConditionalCheckFailedException would).
        configUpdates(account.config);
        // Attempt 2 (the one that actually lands): a concurrent writer won
        // in between — the fresh read now carries its newer signal.
        configUpdates({
          ...account.config,
          ads_scope_tier: 'oauth',
          ads_capability_probed_at: '3000-01-01T00:00:00.000Z',
        });
        return Promise.resolve(undefined);
      });

      await syncMetaAdsCapability(account, 'user1');

      // The local mirror and (by extension) the success log must reflect
      // attempt 2's outcome — a no-op — not attempt 1's stale success. The
      // real account object passed in is never mutated by this call.
      expect(account.config.ads_scope_tier).toBeUndefined();
    });

    it('does not backfill when the tier cannot be determined', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('unknown');

      const result = await syncMetaAdsCapability(latchedAccount(), 'user1');

      expect(result.outcome).toBe('unchanged');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    const tieredAccount = (tier: 'oauth' | 'asset') =>
      metaAccount({ granted_scopes: [], ads_scope_revoked_at: '2026-07-31T07:00:21.688Z', ads_scope_tier: tier });

    /** Runs the sweep and applies its write to a saved record, as the CAS loop would. */
    const sweepAndSave = async (account: any, freshConfig: Record<string, any> = account.config) => {
      const saved: Record<string, any> = { ...freshConfig };
      mockUpdateAccountConfig.mockImplementationOnce(async (_u: any, _p: any, _a: any, mutate: any) => {
        const { updates, unset } = mutate({ ...saved });
        Object.assign(saved, updates);
        for (const key of unset ?? []) delete saved[key];
      });
      await syncMetaAdsCapability(account, 'user1');
      return saved;
    };

    it.each([
      ['asset', 'oauth'],
      ['oauth', 'asset'],
    ] as const)('reclassifies a recorded %s tier as %s while the account stays denied', async (stored, now) => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue(now);
      const account = tieredAccount(stored);

      const saved = await sweepAndSave(account);

      expect(saved.ads_scope_tier).toBe(now);
      expect(saved.ads_scope_revoked_at).toBe('2026-07-31T07:00:21.688Z');
      expect(typeof saved.ads_capability_probed_at).toBe('string');
      expect(account.config.ads_scope_tier).toBe(now);
    });

    it('keeps the recorded tier when Meta cannot classify the refusal', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('unknown');
      const account = tieredAccount('asset');

      await syncMetaAdsCapability(account, 'user1');

      expect(mockClassifyAdsRefusalTier).toHaveBeenCalledWith('EAA-token');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
      expect(account.config.ads_scope_tier).toBe('asset');
    });

    it.each([
      ['a newer signal landed', { ads_capability_probed_at: '3000-01-01T00:00:00.000Z' }],
      ['a reconnect replaced the token', { access_token: 'EAA-reconnected' }],
    ])('does not reclassify when %s during the sweep', async (_why, concurrent) => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      mockClassifyAdsRefusalTier.mockResolvedValue('oauth');
      const account = tieredAccount('asset');

      const saved = await sweepAndSave(account, { ...account.config, ...concurrent });

      expect(saved.ads_scope_tier).toBe('asset');
      expect(account.config.ads_scope_tier).toBe('asset');
    });
  });


  describe('proactive detection — scope lost with no run to notice it', () => {
    it('records the revocation and alerts the owner', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(result.outcome).toBe('revoked');
      const [userId, platform, accountId] = mockUpdateAccountConfig.mock.calls[0];
      expect(userId).toBe('user1');
      expect(platform).toBe('meta');
      expect(accountId).toBe(AD_ACCOUNT_ID);
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(typeof updates.ads_scope_revoked_at).toBe('string');
      // The grant must be narrowed too, or the revocation is inert — see below.
      expect(updates.granted_scopes).toEqual(['pages_show_list']);
    });

    /**
     * Caught by running the reconciler against a real denied account: the marker
     * was written and getMetaAdsScopeState still returned 'granted', because an
     * affirmative ads scope in `granted_scopes` outranks `ads_scope_revoked_at`.
     * The revocation was recorded and changed nothing — the gate kept letting
     * reads through and Settings kept saying "Active".
     */
    it('makes the revocation actually take effect, not merely record it', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });

      await syncMetaAdsCapability(account, 'user1');

      expect(getMetaAdsScopeState(account.config)).toBe('missing');
    });
  });

  /**
   * Greptile P1 follow-up: a plain fresh-read retry only guarantees the WRITE
   * reflects current DB state, not that the DECISION being written is the
   * newer of two independently-arrived-at conclusions. Two processes can each
   * probe Meta for the same account close together — this sweep and a live
   * chat run's read failure — and reach opposite answers. Whichever write
   * loses a CAS conflict must not reapply its own now-stale decision over a
   * newer one that landed in between.
   */
  describe('a newer probe elsewhere always wins (probedAt guard)', () => {
    it('does not reverse a recovery that was probed more recently than this denial', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      // Simulate: between this call's probe and its write, a concurrent
      // recovery landed with a probe timestamp in the future relative to
      // whatever this call captures internally (any probedAt this call
      // computes falls before "the year 3000").
      const newerFreshConfig = {
        ...configSnapshot,
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_capability_probed_at: '3000-01-01T00:00:00.000Z',
      };
      delete newerFreshConfig.ads_scope_revoked_at;

      await syncMetaAdsCapability(account, 'user1');

      const { updates, unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], newerFreshConfig);
      expect(updates).toEqual({});
      expect(unset).toEqual([]);
    });

    it('does not reverse a revocation that was probed more recently than this recovery', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('accessible');
      const account = latchedAccount();
      const configSnapshot = { ...account.config };

      const newerFreshConfig = {
        ...configSnapshot,
        ads_scope_revoked_at: '2026-08-14T12:00:00.000Z',
        ads_capability_probed_at: '3000-01-01T00:00:00.000Z',
      };

      await syncMetaAdsCapability(account, 'user1');

      const { updates, unset } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], newerFreshConfig);
      expect(updates).toEqual({});
      expect(unset).toEqual([]);
    });

    it('stamps its own probe time on a write that does apply', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('denied');
      const account = metaAccount({
        granted_scopes: ['ads_read', 'pages_show_list'],
        ads_scope_denied_seen_at: '2026-08-12T07:00:00.000Z',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(typeof updates.ads_capability_probed_at).toBe('string');
    });
  });

  describe('never acts on absence of proof', () => {
    it('does nothing when Meta could not give a clear answer', async () => {
      // A Meta outage must not revoke every connection we have.
      mockProbeAdsAccountAccess.mockResolvedValue('unknown');

      const result = await syncMetaAdsCapability(metaAccount({ granted_scopes: ['ads_read'] }), 'user1');

      expect(result.outcome).toBe('undetermined');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    it('does not clear a revocation when access cannot be determined', async () => {
      mockProbeAdsAccountAccess.mockResolvedValue('unknown');
      const account = latchedAccount();

      await syncMetaAdsCapability(account, 'user1');

      expect(getMetaAdsScopeState(account.config)).toBe('missing');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    it('never throws when Meta itself throws', async () => {
      mockProbeAdsAccountAccess.mockRejectedValue(new Error('ECONNRESET'));

      const result = await syncMetaAdsCapability(latchedAccount(), 'user1');

      expect(result.outcome).toBe('error');
      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    it('skips accounts that are not Meta ad accounts', async () => {
      const page = metaAccount({ account_type: 'page', granted_scopes: [] });

      const result = await syncMetaAdsCapability(page, 'user1');

      expect(result.outcome).toBe('skipped');
      expect(mockProbeAdsAccountAccess).not.toHaveBeenCalled();
    });

    it('skips an account with no access token to ask with', async () => {
      const tokenless = metaAccount({ granted_scopes: [] });
      delete tokenless.config.access_token;

      const result = await syncMetaAdsCapability(tokenless, 'user1');

      expect(result.outcome).toBe('skipped');
      expect(mockProbeAdsAccountAccess).not.toHaveBeenCalled();
    });
  });

  /**
   * ENG-2232: before this, Page access was only ever probed once, at
   * connect/reconnect time (metaAuth.ts) — nothing revisited it, so an
   * already-connected account whose Page access was never granted (or was
   * revoked later) stayed reported as ads_capable:true indefinitely unless the
   * user redid a full OAuth reconnect. This is the twice-daily sweep's half of
   * that fix: it must persist has_meta_pages itself, independent of the
   * ads-scope outcome above, since Page access is a second, separate Meta
   * grant.
   */
  describe('Page access reconciliation (ENG-2232)', () => {
    beforeEach(() => {
      // Undetermined on purpose: isolates the Page-probe write from the
      // ads-scope write assertions covered elsewhere in this file.
      mockProbeAdsAccountAccess.mockResolvedValue('unknown');
    });

    it('persists has_meta_pages:true the first time Pages are found for an unprobed account', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(mockGetPageAccess).toHaveBeenCalledWith('EAA-token');
      const [userId, platform, accountId] = mockUpdateAccountConfig.mock.calls[0];
      expect(userId).toBe('user1');
      expect(platform).toBe('meta');
      expect(accountId).toBe(AD_ACCOUNT_ID);
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates).toEqual({
        has_meta_pages: true,
        accessible_page_ids: ['1010991085424542'],
        meta_page_count: 1,
        page_access_probed_at: expect.any(String),
      });
      expect(account.config.has_meta_pages).toBe(true);
    });

    it('persists has_meta_pages:false when PAGE LIST comes back empty for an already-connected account', async () => {
      // The exact production case (ENG-2232): ad account 1209971551106961
      // stayed ads_capable:true indefinitely because nothing but a manual
      // OAuth reconnect ever probed Page access. The twice-daily sweep now
      // catches it without the customer having to reconnect.
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: [] });
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates).toEqual({ has_meta_pages: false, meta_page_count: 0, page_access_probed_at: expect.any(String) });
      expect(account.config.has_meta_pages).toBe(false);
    });

    /**
     * ENG-2232 code review follow-up: the Page-access write must use the same
     * function-form CAS discipline as the ads-scope writes above, for the
     * identical reason — a plain object reapplied unchanged on every retry
     * could clobber a concurrent writer's (another sweep's, or a reconnect's)
     * newer Page probe. Mirrors 'does not record a suspicion that a newer
     * recovery has already superseded' above.
     */
    it('defers to a fresher concurrent Page probe instead of overwriting it with stale data', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const [, , , configUpdates] = mockUpdateAccountConfig.mock.calls[0];
      expect(typeof configUpdates).toBe('function');

      // A concurrent writer (another sweep run, or the user's own reconnect)
      // already landed a NEWER, more authoritative Page probe in between this
      // sweep's own probe and its write finally committing — e.g. the
      // reconnect's cross-check found a wrong-Page mismatch this sweep's
      // simpler "at least one Page" answer doesn't know about.
      const newerFreshConfig = {
        ...configSnapshot,
        has_meta_pages: false,
        existing_ads_page_id: '1010991085424542',
        page_access_probed_at: '3000-01-01T00:00:00.000Z',
      };
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], newerFreshConfig);
      expect(updates).toEqual({});
    });

    it('does not mirror or report its own verdict when a newer Page probe rejects the write', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const newer = { ...account.config, has_meta_pages: false, page_access_probed_at: '3000-01-01T00:00:00.000Z' };
      mockUpdateAccountConfig.mockImplementationOnce(async (_u: any, _p: any, _a: any, mutate: any) => mutate(newer));
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await syncMetaAdsCapability(account, 'user1');

      expect(account.config.has_meta_pages).toBeUndefined();
      expect(account.config.accessible_page_ids).toBeUndefined();
      expect(log.mock.calls.flat().join(' ')).not.toContain('Page access confirmed');
      log.mockRestore();
    });

    it('does not write when the newly-probed answer matches what is already recorded', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: true,
        accessible_page_ids: ['1010991085424542'],
        meta_page_count: 1,
      });

      await syncMetaAdsCapability(account, 'user1');

      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
    });

    it('leaves the recorded value untouched when the Page probe itself fails', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: [], pagesError: 'rate limited' });
      const account = metaAccount({ granted_scopes: ['ads_read'], has_meta_pages: true });

      await syncMetaAdsCapability(account, 'user1');

      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
      expect(account.config.has_meta_pages).toBe(true);
    });
  });

  /**
   * PR #4320 follow-up (post-merge review items 2–4, 1 for the sweep).
   */
  describe('Page lookup failures, stale fields, incomplete lists (PR #4320 follow-up)', () => {
    beforeEach(() => {
      mockProbeAdsAccountAccess.mockResolvedValue('unknown');
    });

    it.each([
      ['a debug_token error', 'debug_token failed: (#100) invalid'],
      ['a timeout', 'The operation was aborted due to timeout'],
    ])('keeps Page access unknown after %s: never writes has_meta_pages:false', async (_label, pagesError) => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: [], pagesError });
      const account = metaAccount({ granted_scopes: ['ads_read'], meta_page_health_error: 'no granted Page could be read' });

      const result = await syncMetaAdsCapability(account, 'user1');

      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
      expect(account.config.has_meta_pages).toBeUndefined();
      expect(result.outcome).toBe('undetermined');
    });

    it('clears meta_page_health_error and updates meta_page_count after a successful probe', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1499619153225877'] });
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: true,
        accessible_page_ids: ['1499619153225877'],
        meta_page_count: 0,
        meta_page_health_error: 'no granted Page could be read',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const mutation = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(mutation.updates).toEqual({
        has_meta_pages: true,
        meta_page_count: 1,
        page_access_probed_at: expect.any(String),
      });
      expect(mutation.unset).toEqual(['meta_page_health_error']);
      expect(account.config.meta_page_health_error).toBeUndefined();
      expect(account.config.meta_page_count).toBe(1);
    });

    it('keeps a partial Page list, flags it incomplete, and skips the wrong-Page verdict', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['111'], pagesIncomplete: true });
      mockGetExistingAdPageIds.mockResolvedValueOnce(['222']);
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(mockGetExistingAdPageIds).not.toHaveBeenCalled();
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates).toEqual({
        has_meta_pages: true,
        accessible_page_ids: ['111'],
        meta_page_count: 1,
        meta_pages_incomplete: true,
        page_access_probed_at: expect.any(String),
      });
    });

    it('drops the incomplete flag once a later probe reads every Page', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['111', '222'] });
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: true,
        accessible_page_ids: ['111'],
        meta_page_count: 1,
        meta_pages_incomplete: true,
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const mutation = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(mutation.unset).toEqual(['meta_pages_incomplete']);
      expect(mutation.updates.accessible_page_ids).toEqual(['111', '222']);
      expect(account.config.meta_pages_incomplete).toBeUndefined();
    });

    it('incomplete list keeps a recorded wrong-Page verdict when that Page is not among the readable IDs', async () => {
      // Francisco's personal account: ads run under 357155994139096, which the login can't access.
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1499619153225877'], pagesIncomplete: true });
      const account = metaAccount({
        granted_scopes: ['ads_read', 'ads_management'],
        has_meta_pages: false,
        existing_ads_page_id: '357155994139096',
        accessible_page_ids: [],
        meta_page_count: 0,
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const mutation = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(mutation.updates.has_meta_pages).toBe(false);
      expect(mutation.updates).not.toHaveProperty('existing_ads_page_id');
      expect(mutation.updates.meta_pages_incomplete).toBe(true);
      const saved = { ...configSnapshot, ...mutation.updates };
      expect(saved.existing_ads_page_id).toBe('357155994139096');
      expect(account.config.has_meta_pages).toBe(false);
      expect(account.config.existing_ads_page_id).toBe('357155994139096');
      const cap = describeMetaAdsCapability(account);
      expect(cap.can_create_ads).toBe(false);
      expect(cap.capability_warning).toContain('357155994139096');
    });

    it('incomplete list may lift the wrong-Page verdict when the stored Page IS readable', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['357155994139096'], pagesIncomplete: true });
      const account = metaAccount({
        granted_scopes: ['ads_read', 'ads_management'],
        has_meta_pages: false,
        existing_ads_page_id: '357155994139096',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const mutation = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(mutation.updates.has_meta_pages).toBe(true);
      expect(account.config.has_meta_pages).toBe(true);
      expect(describeMetaAdsCapability(account).can_create_ads).not.toBe(false);
    });

    /** A reconnect saves `reconnected` while the sweep's Page lookup is still pending. */
    const reconnectDuringLookup = (reconnected: Record<string, any>) => {
      const db: { saved: Record<string, any> } = { saved: {} };
      mockGetPageAccess.mockImplementationOnce(async () => {
        db.saved = reconnected;
        return { pageIds: ['1499619153225877'], pagesIncomplete: true };
      });
      mockUpdateAccountConfig.mockImplementationOnce(async (_u: any, _p: any, _a: any, mutate: any) => {
        const { updates, unset } = mutate(db.saved);
        db.saved = { ...db.saved, ...updates };
        for (const key of unset ?? []) delete db.saved[key];
      });
      return db;
    };

    it('incomplete list keeps a wrong-Page verdict a reconnect recorded during the lookup (ENG-3237)', async () => {
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const db = reconnectDuringLookup({ ...account.config, has_meta_pages: false, existing_ads_page_id: '357155994139096' });

      await syncMetaAdsCapability(account, 'user1');

      expect(db.saved.has_meta_pages).toBe(false);
      expect(db.saved.existing_ads_page_id).toBe('357155994139096');
      expect(account.config.has_meta_pages).toBe(false);
      expect(account.config.existing_ads_page_id).toBe('357155994139096');
      const cap = describeMetaAdsCapability({ ...account, config: db.saved });
      expect(cap.can_create_ads).toBe(false);
      expect(cap.capability_warning).toContain('357155994139096');
    });

    it('incomplete list does not restore a wrong-Page verdict a reconnect cleared during the lookup (ENG-3237)', async () => {
      const account = metaAccount({ granted_scopes: ['ads_read'], has_meta_pages: false, existing_ads_page_id: '357155994139096' });
      const reconnected: Record<string, any> = { ...account.config, has_meta_pages: true };
      delete reconnected.existing_ads_page_id;
      const db = reconnectDuringLookup(reconnected);

      await syncMetaAdsCapability(account, 'user1');

      expect(db.saved.has_meta_pages).toBe(true);
      expect(db.saved.existing_ads_page_id ?? undefined).toBeUndefined();
      expect(account.config.has_meta_pages).toBe(true);
      expect(account.config.existing_ads_page_id).toBeUndefined();
      expect(describeMetaAdsCapability({ ...account, config: db.saved }).can_create_ads).not.toBe(false);
    });

    it('writes no Page answer when a reconnect replaced the token during the lookup (ENG-3237)', async () => {
      const account = metaAccount({ granted_scopes: ['ads_read'], has_meta_pages: true, accessible_page_ids: ['1499619153225877'] });
      const reconnected = {
        ...account.config,
        access_token: 'EAA-reconnected',
        has_meta_pages: false,
        existing_ads_page_id: '357155994139096',
      };
      const db = reconnectDuringLookup(reconnected);
      const log = jest.spyOn(console, 'log');

      await syncMetaAdsCapability(account, 'user1');

      expect(db.saved).toEqual(reconnected);
      expect(account.config.has_meta_pages).toBe(true);
      expect(account.config.page_access_probed_at).toBeUndefined();
      expect(account.config.meta_pages_incomplete).toBeUndefined();
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/\[MetaAdsCapabilitySync\] Page access (confirmed|missing)/));
      log.mockRestore();
    });

    it('sweep reads all 51 granted Pages (no connect-only cap) and recovers a stale zero record', async () => {
      const ids = Array.from({ length: 51 }, (_, n) => String(1000 + n));
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ids });
      const account = metaAccount({ granted_scopes: ['ads_read', 'ads_management'], has_meta_pages: false, meta_page_count: 0, accessible_page_ids: [] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(mockGetPageAccess.mock.calls[0][1]?.capGranularPages).not.toBe(true);
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates.has_meta_pages).toBe(true);
      expect(updates.meta_page_count).toBe(51);
      expect(account.config.accessible_page_ids).toHaveLength(51);
      expect(describeMetaAdsCapability(account).ads_capable).toBe(true);
      expect(describeMetaAdsCapability(account).can_create_ads).not.toBe(false);
    });
  });

  /**
   * ENG-2232 — the subtler sibling of the block above: "has at least one
   * Page" isn't the same as "has the Page this account's own ads actually
   * run under". Lets the sweep catch an account that holds access to some
   * unrelated Page while its real ads keep failing.
   */
  describe('wrong-Page cross-check (ENG-2232)', () => {
    beforeEach(() => {
      mockProbeAdsAccountAccess.mockResolvedValue('unknown');
    });

    it('downgrades has_meta_pages to false and names the Page when existing ads use a Page outside the accessible set', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['page_unrelated'] });
      mockGetExistingAdPageIds.mockResolvedValueOnce(['1010991085424542']);
      const account = metaAccount({ granted_scopes: ['ads_read'] });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      expect(mockGetExistingAdPageIds).toHaveBeenCalledWith(AD_ACCOUNT_ID, 'EAA-token');
      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates).toEqual({
        has_meta_pages: false,
        existing_ads_page_id: '1010991085424542',
        accessible_page_ids: ['page_unrelated'],
        meta_page_count: 1,
        page_access_probed_at: expect.any(String),
      });
      expect(account.config.has_meta_pages).toBe(false);
      expect(account.config.existing_ads_page_id).toBe('1010991085424542');
    });

    it('keeps has_meta_pages true (no write) when the accessible Pages already match the one existing ads use', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      mockGetExistingAdPageIds.mockResolvedValueOnce(['1010991085424542']);
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: true,
        accessible_page_ids: ['1010991085424542'],
        meta_page_count: 1,
      });

      await syncMetaAdsCapability(account, 'user1');

      expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
      expect(account.config.has_meta_pages).toBe(true);
    });

    it('does not run the cross-check when PAGE LIST itself is already empty (nothing to tighten)', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: [] });
      const account = metaAccount({ granted_scopes: ['ads_read'] });

      await syncMetaAdsCapability(account, 'user1');

      expect(mockGetExistingAdPageIds).not.toHaveBeenCalled();
    });

    it('clears a stale existing_ads_page_id once the mismatch is fixed', async () => {
      mockGetPageAccess.mockResolvedValueOnce({ pageIds: ['1010991085424542'] });
      mockGetExistingAdPageIds.mockResolvedValueOnce(['1010991085424542']);
      const account = metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: false,
        existing_ads_page_id: '1010991085424542',
      });
      const configSnapshot = { ...account.config };

      await syncMetaAdsCapability(account, 'user1');

      const { updates } = resolveMutation(mockUpdateAccountConfig.mock.calls[0], configSnapshot);
      expect(updates).toEqual({
        has_meta_pages: true,
        existing_ads_page_id: null,
        accessible_page_ids: ['1010991085424542'],
        meta_page_count: 1,
        page_access_probed_at: expect.any(String),
      });
      expect(account.config.has_meta_pages).toBe(true);
      expect(account.config.existing_ads_page_id).toBeUndefined();
    });

    describe('failed ad-Page lookup is unverified, not "no ads" (ENG-3237)', () => {
      const E = '357155994139096';
      const blocked = () => metaAccount({
        granted_scopes: ['ads_read'],
        has_meta_pages: false,
        existing_ads_page_id: E,
        accessible_page_ids: [],
      });

      /** Runs the sweep with a complete Page list; `saved` is the DB row the write lands on. */
      const sweep = async (account: any, pageIds: string[], adPages: string[] | undefined, duringLookup?: Record<string, any>) => {
        const db: { saved: Record<string, any> } = { saved: { ...account.config } };
        mockGetPageAccess.mockResolvedValueOnce({ pageIds });
        mockGetExistingAdPageIds.mockImplementationOnce(async () => {
          if (duringLookup) db.saved = duringLookup;
          return adPages;
        });
        mockUpdateAccountConfig.mockImplementationOnce(async (_u: any, _p: any, _a: any, mutate: any) => {
          const { updates, unset } = mutate(db.saved);
          db.saved = { ...db.saved, ...updates };
          for (const key of unset ?? []) delete db.saved[key];
        });
        await syncMetaAdsCapability(account, 'user1');
        return db;
      };

      it('keeps the wrong-Page verdict when the recorded Page is not readable', async () => {
        const account = blocked();
        const db = await sweep(account, ['page_unrelated'], undefined);

        expect(db.saved.has_meta_pages).toBe(false);
        expect(db.saved.existing_ads_page_id).toBe(E);
        expect(db.saved.accessible_page_ids).toEqual(['page_unrelated']);
        expect(account.config.has_meta_pages).toBe(false);
        expect(account.config.existing_ads_page_id).toBe(E);
        expect(describeMetaAdsCapability({ ...account, config: db.saved }).can_create_ads).toBe(false);
      });

      it('lifts the verdict when the recorded Page is now readable', async () => {
        const db = await sweep(blocked(), [E], undefined);

        expect(db.saved.has_meta_pages).toBe(true);
        expect(db.saved.existing_ads_page_id ?? undefined).toBeUndefined();
      });

      it('a successful empty answer still lifts the verdict', async () => {
        const db = await sweep(blocked(), ['page_unrelated'], []);

        expect(db.saved.has_meta_pages).toBe(true);
        expect(db.saved.existing_ads_page_id ?? undefined).toBeUndefined();
      });

      it('keeps a verdict a reconnect recorded during the lookup', async () => {
        const account = metaAccount({ granted_scopes: ['ads_read'] });
        // Same token: the replaced-token guard does not apply, only the fresh read does.
        const db = await sweep(account, ['page_unrelated'], undefined, {
          ...account.config, has_meta_pages: false, existing_ads_page_id: E,
        });

        expect(db.saved.has_meta_pages).toBe(false);
        expect(db.saved.existing_ads_page_id).toBe(E);
        expect(account.config.has_meta_pages).toBe(false);
        expect(account.config.existing_ads_page_id).toBe(E);
      });

      it('does not restore a verdict a reconnect cleared during the lookup', async () => {
        const account = blocked();
        const reconnected: Record<string, any> = { ...account.config, has_meta_pages: true };
        delete reconnected.existing_ads_page_id;
        const db = await sweep(account, ['page_unrelated'], undefined, reconnected);

        expect(db.saved.has_meta_pages).toBe(true);
        expect(db.saved.existing_ads_page_id ?? undefined).toBeUndefined();
        expect(account.config.has_meta_pages).toBe(true);
      });
    });
  });
});
