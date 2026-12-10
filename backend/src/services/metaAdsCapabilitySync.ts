/**
 * Reconcile a Meta ad account's recorded Ads capability with Meta's own answer.
 *
 * WHY THIS EXISTS (ENG-1158)
 * --------------------------
 * ENG-629 taught us to record what we learn when Meta refuses an ads read. That
 * record is durable and load-bearing — the pre-flight gate reads it and refuses
 * locally, without calling Meta — but until now nothing ever revisited it. Two
 * consequences, both visible in the live record for account 922903076601160:
 *
 *  1. NO WAY BACK. `ads_scope_revoked_at` was cleared only by our own OAuth
 *     reconnect, which replaces the config wholesale. An owner who re-granted
 *     the Ads permission on Meta's Business Integrations page — which is where
 *     Meta itself sends people — would stay refused forever, because the gate
 *     short-circuits before anything can notice the grant came back.
 *
 *  2. DETECTION ONLY ON USE. Scope loss surfaced only when a run happened to
 *     attempt a read. With no schedule, or a paused one, the connection sat
 *     quietly broken.
 *
 * The refresh cron already sweeps every Meta ad account twice a day holding a
 * valid token, which is exactly what `debug_token` needs. This module is the
 * per-account reconciliation it performs.
 *
 * WHY THIS ASKS BY TRYING, NOT BY READING SCOPES
 * ----------------------------------------------
 * Two independent grants must line up before an ads read works: the user
 * granting our app `ads_read`, and the ad account's owner granting that user
 * access to that ad account. A token's scopes only ever show the first.
 * Production account 922903076601160 has the scope and not the account grant —
 * `/me/permissions` reports `ads_read` granted with nothing declined, while the
 * same token is refused by the ad account itself. Reconciling on scopes would
 * therefore have declared the reported account healthy and cleared the very
 * refusal that was protecting it.
 *
 * THE ASYMMETRY THAT GOVERNS EVERY BRANCH
 * ---------------------------------------
 * Meta's answer is authoritative only when we actually get one. `probeAdsAccountAccess`
 * returns 'unknown' for anything that is not a clear yes or a clear ads-scope
 * refusal, and that is NOT "no access" — treating it as such would revoke every
 * healthy connection we have during a Meta outage. An undetermined answer
 * changes nothing at all, in either direction.
 */

import { ConnectedAccount } from './connectedAccountsDb';
import { metaService } from './metaService';
import { getMetaAdsScopeState, META_ADS_READ_SCOPES } from '../utils/metaAdsScope';

export type MetaAdsCapabilitySyncOutcome =
  /** Not a Meta ad account, or no token to ask with. */
  | 'skipped'
  /** Meta could not tell us. Nothing was changed. */
  | 'undetermined'
  /** Meta's answer matches what we already had recorded. */
  | 'unchanged'
  /** First refusal seen. Recorded as a suspicion only — nothing user-visible changed. */
  | 'suspected'
  /** Meta confirms the ads scope is gone; recorded so every surface reports it. */
  | 'revoked'
  /** Meta confirms the ads scope is back; the stale refusal has been retracted. */
  | 'recovered'
  /** Something failed. Nothing partial was left behind that could mislead. */
  | 'error';

export interface MetaAdsCapabilitySyncResult {
  outcome: MetaAdsCapabilitySyncOutcome;
  error?: string;
}

/**
 * Ask Meta what this connection can actually do, and make our record agree.
 *
 * Never throws: this runs inside a sweep over every user, and one bad account
 * must not abort the rest.
 *
 * @param account - The connected Meta ad account (config updated in place on a write).
 * @param userId  - Owner user id, required to persist and to address the alert.
 */
export const syncMetaAdsCapability = async (
  account: ConnectedAccount,
  userId: string
): Promise<MetaAdsCapabilitySyncResult> => {
  const platform = account?.platform as string;
  const config = account?.config as Record<string, any> | undefined;

  const isAdAccount =
    (platform === 'meta' || platform === 'facebook') && config?.account_type === 'ad_account';
  if (!isAdAccount || !config?.access_token || !account?.account_id || !userId) {
    return { outcome: 'skipped' };
  }

  try {
    // ENG-2232: Page access is a second, independent Meta grant that the
    // ads-scope probe below says nothing about — a token can hold ads_read
    // with zero accessible Pages, and every AD_CREATIVE needs a page_id.
    // Previously this was only probed once, at connect/reconnect time, so an
    // already-connected account whose Page access was never granted (or was
    // later revoked) stayed reported as ads_capable:true indefinitely unless
    // the user redid a full OAuth reconnect. Probed here too, on the same
    // twice-daily sweep, best-effort and independent of the ads-scope outcome
    // below: a failure here must not affect that outcome.
    try {
      // getPageAccess, not getPages: getPages is best-effort and returns [] when
      // the lookup fails, which this sweep used to persist as has_meta_pages:false
      // (PR #4320 follow-up). A failed or timed-out lookup is unknown and writes
      // nothing; a partial read keeps the readable Pages but no verdict.
      // The login this lookup answers for; the write below is dropped if a reconnect
      // has replaced it by then.
      const lookupToken = config.access_token;
      const access = await metaService.getPageAccess(lookupToken);
      if (access.pagesError) {
        throw new Error(`Page lookup failed, leaving Page access as recorded: ${access.pagesError}`);
      }
      // The moment THIS probe's answer was learned — same reason as the
      // ads-scope probe's own `probedAt` below (Greptile P1 follow-up): every
      // retry of the write guards against a concurrent writer's NEWER Page
      // probe, not against itself.
      const pageProbedAt = new Date().toISOString();
      const newAccessiblePageIds: string[] = access.pageIds;
      const newIncomplete = access.pagesIncomplete === true;
      const newPageCount = newAccessiblePageIds.length;
      let newHasPages = newPageCount > 0;
      let newExistingAdsPageId: string | undefined;
      let adPagesLookupFailed = false;
      // Skipped on an incomplete list: the unreadable Page could be the one the
      // existing ads use, so a miss would be a false wrong-Page verdict.
      if (newHasPages && !newIncomplete) {
        // ENG-2232: "has at least one Page" isn't the same as "has the Page
        // this account's own ads actually run under" — an account can hold
        // access to some unrelated Page while its real ads keep failing.
        // `getExistingAdPageIds` never throws and returns undefined on failure,
        // which leaves a recorded wrong-Page verdict unverified (see below).
        const existingPageIds = await metaService.getExistingAdPageIds(
          config.ad_account_id || account.account_id,
          config.access_token
        );
        adPagesLookupFailed = existingPageIds === undefined;
        const accessiblePageIds = new Set(newAccessiblePageIds);
        const uncovered = existingPageIds?.filter(id => !accessiblePageIds.has(id)) ?? [];
        // Only a verdict when EVERY Page this account's existing ads use is
        // uncovered — a multi-Page account with partial coverage still has a
        // valid Page to build new campaigns under.
        if (uncovered.length > 0 && uncovered.length === existingPageIds?.length) {
          newHasPages = false;
          newExistingAdsPageId = uncovered[0];
        }
      }
      // An incomplete list (an unreadable Page could be any of the granted ones)
      // or a failed ad-Page lookup can't overturn a recorded wrong-Page verdict.
      // Keep it unless its existing-ads Page is among the readable IDs. Takes the
      // config to judge against: the write below must use its own fresh read.
      const verdictAgainst = (cfg: Record<string, any>) => {
        const stored = typeof cfg.existing_ads_page_id === 'string' ? cfg.existing_ads_page_id : undefined;
        const unverified = newIncomplete || adPagesLookupFailed;
        if (unverified && cfg.has_meta_pages === false && stored && !newAccessiblePageIds.includes(stored)) {
          return { hasPages: false, existingAdsPageId: stored };
        }
        return { hasPages: newHasPages, existingAdsPageId: newExistingAdsPageId };
      };
      let verdict = verdictAgainst(config);

      // Order-independent — Graph API doesn't guarantee stable ordering across calls.
      const pageIdSetChanged = (a: string[], b: string[]) =>
        a.length !== b.length || new Set(a).size !== new Set([...a, ...b]).size;

      // Everything besides has_meta_pages / accessible_page_ids / existing_ads_page_id
      // that a successful probe settles: a stale connect-time health error (it
      // kept can_create_ads false until reconnect), a stale count (it steers
      // classifyMetaPageBlocker), and the incomplete-list flag.
      const derivedChanged = (cfg: Record<string, any>) =>
        !!cfg.meta_page_health_error ||
        cfg.meta_page_count !== newPageCount ||
        (cfg.meta_pages_incomplete === true) !== newIncomplete;

      const currentExistingAdsPageId =
        typeof config.existing_ads_page_id === 'string' ? config.existing_ads_page_id : undefined;
      const currentAccessiblePageIds: string[] = Array.isArray(config.accessible_page_ids)
        ? config.accessible_page_ids
        : [];
      // Cheap pre-check against the config already in hand, purely to skip the
      // write attempt (and its DB read) entirely when nothing looks changed —
      // mirrors the 'unchanged' early-return the ads-scope branches below take
      // before ever calling updateAccountConfig. The actual write decision is
      // made fresh inside the function form below, never from this snapshot.
      const likelyChanged =
        config.has_meta_pages !== verdict.hasPages ||
        currentExistingAdsPageId !== verdict.existingAdsPageId ||
        pageIdSetChanged(newAccessiblePageIds, currentAccessiblePageIds) ||
        derivedChanged(config);

      if (likelyChanged) {
        const { updateAccountConfig: persistPageAccess } = await import('./connectedAccountsDb');
        // Function form (same reason as the ads-scope writes below): a CAS
        // retry must decide what to write from THIS attempt's fresh read, not
        // reapply a plain object computed from the config read at the top of
        // this function — a stale pre-computed write reapplied on retry could
        // silently clobber a concurrent writer's newer state (e.g. a user's
        // own reconnect landing between this sweep's probe and its write
        // finally committing).
        let superseded: string | undefined;
        await persistPageAccess(userId, platform as any, account.account_id, freshConfig => {
          // A reconnect saves a new token with its own Page answer but no probe
          // time, so the token is what shows that this answer is about the old
          // login. Reset per attempt: only the last CAS invocation counts.
          superseded = freshConfig.access_token !== lookupToken
            ? 'the account was reconnected during the Page lookup'
            : undefined;
          if (superseded) return { updates: {}, skip: true };

          // A fresher Page probe already landed (another sweep run, or a
          // connect/reconnect) — that answer is newer than this one; defer to
          // it instead of overwriting with stale data.
          const storedProbedAt = freshConfig.page_access_probed_at;
          if (typeof storedProbedAt === 'string' && storedProbedAt > pageProbedAt) {
            superseded = 'a newer Page check was saved during the lookup';
            return { updates: {}, skip: true };
          }

          const freshExistingAdsPageId =
            typeof freshConfig.existing_ads_page_id === 'string' ? freshConfig.existing_ads_page_id : undefined;
          const freshAccessiblePageIds: string[] = Array.isArray(freshConfig.accessible_page_ids)
            ? freshConfig.accessible_page_ids
            : [];
          verdict = verdictAgainst(freshConfig);
          const existingAdsPageIdChanged = freshExistingAdsPageId !== verdict.existingAdsPageId;
          const accessiblePageIdsChanged = pageIdSetChanged(newAccessiblePageIds, freshAccessiblePageIds);

          if (
            freshConfig.has_meta_pages === verdict.hasPages &&
            !existingAdsPageIdChanged &&
            !accessiblePageIdsChanged &&
            !derivedChanged(freshConfig)
          ) {
            return { updates: {}, skip: true };
          }

          const unset: string[] = [];
          if (freshConfig.meta_page_health_error) unset.push('meta_page_health_error');
          if (!newIncomplete && freshConfig.meta_pages_incomplete !== undefined) unset.push('meta_pages_incomplete');

          return {
            updates: {
              has_meta_pages: verdict.hasPages,
              page_access_probed_at: pageProbedAt,
              // Only written when it's actually changing — explicit null (not
              // omitted) so a stale Page id from a PRIOR wrong-page verdict is
              // cleared once that's no longer the reason (e.g. access dropped
              // to zero Pages entirely, or was fixed). Omitted entirely when
              // nothing about it changed, so an unrelated has_meta_pages flip
              // doesn't rewrite a field that was never set to begin with.
              ...(existingAdsPageIdChanged ? { existing_ads_page_id: verdict.existingAdsPageId ?? null } : {}),
              // The actual accessible Page ids, read back by
              // getAccessiblePageIds for the AD_CREATIVE CREATE page_id gate
              // (ENG-2232). Same only-when-changed discipline as the fields
              // above.
              ...(accessiblePageIdsChanged ? { accessible_page_ids: newAccessiblePageIds } : {}),
              ...(freshConfig.meta_page_count !== newPageCount ? { meta_page_count: newPageCount } : {}),
              ...(newIncomplete ? { meta_pages_incomplete: true } : {}),
            },
            ...(unset.length ? { unset } : {}),
          };
        });
        // Thrown into the best-effort catch below: nothing was saved, so neither the
        // in-memory config nor the log may claim this verdict.
        if (superseded) throw new Error(superseded);
        config.has_meta_pages = verdict.hasPages;
        config.existing_ads_page_id = verdict.existingAdsPageId;
        config.accessible_page_ids = newAccessiblePageIds;
        config.page_access_probed_at = pageProbedAt;
        config.meta_page_count = newPageCount;
        delete config.meta_page_health_error;
        if (newIncomplete) config.meta_pages_incomplete = true;
        else delete config.meta_pages_incomplete;
        console.log(
          `[MetaAdsCapabilitySync] Page access ${verdict.hasPages ? 'confirmed' : 'missing'} for user ${userId} account ${account.account_id} ` +
          `(${newPageCount} Page(s)${newIncomplete ? ', list incomplete' : ''}${verdict.existingAdsPageId ? `, existing ads use Page ${verdict.existingAdsPageId}` : ''})`
        );
      }
    } catch (pageError: any) {
      console.warn(
        `[MetaAdsCapabilitySync] Could not reconcile Page access for user ${userId} account ${account.account_id}: ${pageError?.message || pageError}`
      );
    }

    const access = await metaService.probeAdsAccountAccess(
      config.access_token,
      config.ad_account_id || account.account_id
    );

    // Absence of proof. Change nothing — in either direction.
    if (access === 'unknown') return { outcome: 'undetermined' };

    // The moment THIS probe's answer was learned (Greptile P1 follow-up — see
    // ads_capability_probed_at doc in utils/metaAdsScope.ts). Captured once,
    // right after the probe resolves, so every retry of the write below
    // guards against a concurrent writer's NEWER probe, not against itself.
    const probedAt = new Date().toISOString();

    const { updateAccountConfig } = await import('./connectedAccountsDb');
    const recordedState = getMetaAdsScopeState(config);

    if (access === 'accessible') {
      // Already not refusing and nothing pending: the twice-daily no-op case.
      // A stale suspicion still has to be cleared, or two unrelated denials a
      // month apart would combine into a "confirmation" that never happened.
      const hasSuspicion = !!config.ads_scope_denied_seen_at;
      const wasRefusing = recordedState === 'missing';
      // ENG-3247: a connect-time permissions-probe failure is recorded as
      // meta_oauth_health_error, which describeMetaAdsCapability reads as
      // "Reconnect required". It only ever meant "we could not check"; a
      // successful ad-account read with this same token is the check
      // succeeding, so it settles that error the way it settles a refusal.
      const hadHealthError = !!config.meta_oauth_health_error;
      if (!wasRefusing && !hasSuspicion && !hadHealthError) return { outcome: 'unchanged' };

      // Retract the refusal.
      //
      // `granted_scopes` goes with them, and that is load-bearing rather than
      // tidiness. A revocation NARROWS the stored grant instead of emptying it,
      // so a recovering account is left holding e.g. ['pages_show_list'] — and
      // getMetaAdsScopeState reads a non-empty grant carrying no ads scope as a
      // proven 'missing' (its final fallthrough). Clearing only the markers would
      // therefore leave the gate still refusing and the row still disconnected:
      // recovery that does not recover, for every account that ever needed it.
      //
      // Dropping it is also the honest record. What remains there after a
      // revocation is our own subtraction, not anything Meta reported, so it
      // cannot stand as a grant. Absent reads as 'unknown', which says exactly
      // what we know: the read works; what was granted, we would have to re-ask.
      const unset = ['ads_scope_denied_seen_at'];
      if (wasRefusing) unset.push('ads_scope_revoked_at', 'granted_scopes', 'ads_scope_tier');
      if (hadHealthError) unset.push('meta_oauth_health_error');

      // Function form (Greptile P1): a CAS retry must decide what to unset from
      // THIS attempt's fresh read, not the read from before the conflict — a
      // stale 'wasRefusing' reapplied on retry could erase a recovery a
      // concurrent writer landed in between.
      //
      // The probedAt guard (Greptile P1 follow-up) covers the deeper version
      // of the same race: even a retry that reads fresh DB state is still
      // running the DECISION "this is a recovery", made from a probe that
      // could be older than a conflicting write that landed in between — e.g.
      // a live chat run's read failure revoking this account moments after
      // this sweep's probe found it accessible. If the state we just read
      // already carries a newer probe's timestamp, that signal is more
      // current than ours; do nothing rather than overwrite it.
      await updateAccountConfig(userId, platform as any, account.account_id, freshConfig => {
        const storedProbedAt = freshConfig.ads_capability_probed_at;
        if (typeof storedProbedAt === 'string' && storedProbedAt > probedAt) {
          return { updates: {}, unset: [] };
        }

        const freshUnset = ['ads_scope_denied_seen_at'];
        if (getMetaAdsScopeState(freshConfig) === 'missing') {
          freshUnset.push('ads_scope_revoked_at', 'granted_scopes', 'ads_scope_tier');
        }
        // Only clear the health error if it was set against THIS token: a
        // reconnect that landed meanwhile owns its own connect-time verdict.
        if (freshConfig.meta_oauth_health_error && freshConfig.access_token === config.access_token) {
          freshUnset.push('meta_oauth_health_error');
        }
        return { updates: { ads_capability_probed_at: probedAt }, unset: freshUnset };
      });
      for (const key of unset) delete config[key];

      // A cleared suspicion is not a recovery: nothing user-visible was ever
      // wrong. Counting it as one would make a transient blip read in monitoring
      // as a customer outage that resolved.
      if (!wasRefusing && hadHealthError) {
        console.log(
          `[MetaAdsCapabilitySync] Ads access confirmed for user ${userId} account ${account.account_id} — cleared a stale connect-time permissions-check error`
        );
        return { outcome: 'recovered' };
      }
      if (!wasRefusing) {
        console.log(
          `[MetaAdsCapabilitySync] Ads access confirmed for user ${userId} account ${account.account_id} — cleared an unconfirmed refusal`
        );
        return { outcome: 'unchanged' };
      }

      console.log(
        `[MetaAdsCapabilitySync] Ads access restored for user ${userId} account ${account.account_id} — cleared the recorded refusal`
      );
      return { outcome: 'recovered' };
    }

    // Denied, and already recorded as such. The revocation itself needs no
    // rewrite, but which grant is missing can change while the refusal stays: the
    // app permission can be removed after an ad-account refusal, or granted again
    // while the ad account still refuses. A tier recorded once would then label
    // Settings wrongly in either direction (ENG-3241), and an account latched
    // before tier classification shipped has none at all. So ask again on every
    // denied sweep, and write only a definitive answer that differs.
    if (recordedState === 'missing') {
      const tier = await metaService.classifyAdsRefusalTier(config.access_token);
      if (tier !== 'unknown' && tier !== config.ads_scope_tier) {
        // Report back whether the write actually applied (Greptile P1): a guard
        // inside can no-op this, and the local mutation and the log line below
        // must not claim a change that didn't happen.
        let applied = false;
        await updateAccountConfig(userId, platform as any, account.account_id, freshConfig => {
          // Reset on every invocation, not just set-once: a CAS conflict
          // re-invokes this closure on each retry attempt, and only the
          // LAST invocation's outcome corresponds to what actually gets
          // persisted (updateAccountConfig returns as soon as one attempt's
          // write succeeds). Without the reset, an earlier attempt setting
          // this true would survive even if that attempt's write then lost
          // its own conflict and a later, guard-rejecting attempt is the
          // one that actually lands (Greptile P1).
          applied = false;
          if (getMetaAdsScopeState(freshConfig) !== 'missing' || freshConfig.ads_scope_tier === tier) {
            return { updates: {}, unset: [] };
          }
          // A reconnect replaces the token without stamping a probe time; this
          // answer describes the old login.
          if (freshConfig.access_token !== config.access_token) {
            return { updates: {}, unset: [] };
          }
          const storedProbedAt = freshConfig.ads_capability_probed_at;
          if (typeof storedProbedAt === 'string' && storedProbedAt > probedAt) {
            return { updates: {}, unset: [] };
          }
          applied = true;
          return { updates: { ads_scope_tier: tier, ads_capability_probed_at: probedAt } };
        });
        if (applied) {
          config.ads_scope_tier = tier;
          console.log(
            `[MetaAdsCapabilitySync] Ads-refusal tier for user ${userId} account ${account.account_id} recorded as ${tier}`
          );
        }
      }
      return { outcome: 'unchanged' };
    }

    // First refusal we have seen for this connection: record the suspicion and
    // stop. Confirmation comes from the next sweep, 12 hours later. One denied
    // probe is weak evidence — Meta returns this refusal transiently, e.g. while
    // a Business Manager permission change propagates — and the two costs are
    // wildly asymmetric. Waiting adds 12 hours to a problem that had already run
    // 13 days unnoticed; acting on a false positive strips a working customer's
    // grant and turns their Settings row red for an outage that is already over.
    //
    // An account already recorded as 'missing' never reaches here — it returned
    // 'unchanged' above, since the agent path already caught it against a read we
    // actually wanted and every surface already reports it.
    const now = new Date().toISOString();
    if (!config.ads_scope_denied_seen_at) {
      // The probedAt guard (Greptile P1 follow-up) applies here too, not only
      // to the confirmed transitions. Without it, a suspicion write delayed
      // past a concurrent recovery could still land afterward — carrying no
      // marker of its own staleness — and sit there until an unrelated LATER
      // denial reads it as "already suspected", skips the two-strike wait, and
      // confirms a false revocation the recovery had already disproved.
      // Stamping probedAt here too, not just on revoke/recover, means every
      // write — suspicion included — always defers to whichever Meta signal
      // was actually learned most recently.
      let wasStale = false;
      await updateAccountConfig(userId, platform as any, account.account_id, freshConfig => {
        const storedProbedAt = freshConfig.ads_capability_probed_at;
        if (typeof storedProbedAt === 'string' && storedProbedAt > now) {
          wasStale = true;
          return { updates: {}, unset: [] };
        }
        return { updates: { ads_scope_denied_seen_at: now, ads_capability_probed_at: now } };
      });
      if (wasStale) {
        console.log(
          `[MetaAdsCapabilitySync] Ads access refusal for user ${userId} account ${account.account_id} is stale — a newer Meta signal already landed, ignoring`
        );
        return { outcome: 'undetermined' };
      }
      config.ads_scope_denied_seen_at = now;
      console.log(
        `[MetaAdsCapabilitySync] Ads access refused for user ${userId} account ${account.account_id} — recorded as suspected, awaiting confirmation next sweep`
      );
      return { outcome: 'suspected' };
    }

    // Narrow the recorded grant as well as stamping the refusal, exactly as the
    // post-flight path does. Without this the revocation is inert: an affirmative
    // ads scope in `granted_scopes` outranks `ads_scope_revoked_at` in
    // getMetaAdsScopeState, so the gate would keep letting reads through and the
    // Settings row would keep saying "Active" while every read fails. Caught by
    // running this against a real denied account, where the marker was written
    // and the state stayed 'granted'.
    //
    // Honest as a record, too: Meta just refused this ad account for lack of an
    // ads permission, so whatever the user granted our app, the ads grant is not
    // in effect for this connection.
    const previous: unknown = config.granted_scopes;
    const retained = (Array.isArray(previous) ? previous : [])
      .filter((s: unknown): s is string => typeof s === 'string')
      .filter((s: string) => !(META_ADS_READ_SCOPES as readonly string[]).includes(s.trim()));

    // Which of the two independent grants is actually missing (ENG-1158
    // follow-up)? An independent, fresh check — not derived from `retained`
    // above, which is our own subtraction and would always say "gone" for
    // both tiers alike. `access_token` is still the token that was just
    // refused, so this call cannot itself trigger a re-refusal.
    const tier = await metaService.classifyAdsRefusalTier(config.access_token);

    // Function form (Greptile P1): `retained` above is computed from the read
    // at the top of this call, which is exactly what a CAS retry must NOT
    // reapply blindly — if a concurrent recovery landed between our read and
    // write, retrying with this stale `retained` would re-narrow a grant that
    // had just been restored. `tier` stays fixed: it came from a live Meta
    // call made once, not from local state that can go stale.
    //
    // The probedAt guard (Greptile P1 follow-up) covers the case a plain
    // fresh-read retry cannot: a concurrent recovery whose probe is NEWER than
    // ours, landed after our read but before our write. Reading its fresh
    // granted_scopes and re-narrowing would still reverse it — the guard makes
    // the write no-op instead, so the more current signal always wins.
    await updateAccountConfig(userId, platform as any, account.account_id, freshConfig => {
      const storedProbedAt = freshConfig.ads_capability_probed_at;
      if (typeof storedProbedAt === 'string' && storedProbedAt > probedAt) {
        return { updates: {}, unset: [] };
      }

      const freshPrevious: unknown = freshConfig.granted_scopes;
      const freshRetained = (Array.isArray(freshPrevious) ? freshPrevious : [])
        .filter((s: unknown): s is string => typeof s === 'string')
        .filter((s: string) => !(META_ADS_READ_SCOPES as readonly string[]).includes(s.trim()));
      return {
        updates: {
          granted_scopes: freshRetained,
          ads_scope_revoked_at: freshConfig.ads_scope_revoked_at || now,
          ads_capability_probed_at: probedAt,
          ...(tier !== 'unknown' ? { ads_scope_tier: tier } : {}),
        },
        unset:
          tier === 'unknown'
            ? ['ads_scope_denied_seen_at', 'ads_scope_tier']
            : ['ads_scope_denied_seen_at'],
      };
    });
    config.granted_scopes = retained;
    config.ads_scope_revoked_at = config.ads_scope_revoked_at || now;
    delete config.ads_scope_denied_seen_at;
    if (tier !== 'unknown') config.ads_scope_tier = tier;
    else delete config.ads_scope_tier;

    console.log(
      `[MetaAdsCapabilitySync] Ads access missing for user ${userId} account ${account.account_id} — recorded; the Settings row and the agent tool now report it as needing reconnection`
    );
    return { outcome: 'revoked' };
  } catch (error: any) {
    const message = error?.message || String(error);
    console.warn(
      `[MetaAdsCapabilitySync] Could not reconcile ads capability for user ${userId} account ${account.account_id}: ${message}`
    );
    return { outcome: 'error', error: message };
  }
};
