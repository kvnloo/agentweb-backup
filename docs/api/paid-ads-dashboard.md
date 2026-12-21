# ENG-3414: paid ads dashboard backend (dark)

## Access and rollout

Both routes use the existing portal `authenticateToken` middleware. Self-call/MCP, outside-agent, restriction-profile and delegated sessions are refused. No tool registration, chat generation, metering, provider mutation, catalog entry, or frontend change is involved.

Every request consistently reloads the viewer and organization. Access requires:

- Current membership in the organization, a non-deactivated user, and owner/admin authority through the existing `roleOf` convention. Global `isAdmin` grants nothing here.
- Exactly `Organization.paidAdsDashboardEnabled === true`. Missing, false, strings and numbers deny.
- In `NODE_ENV=production`, organization `3583d005-434b-449f-901d-1b250452d19d` (xCures) only. Development uses the same field and authorization path for any organization, including a synthetic one. There are no runtime fixtures or test-only authorization branches.
- Existing `/paid-social` page access. Resolve the billing principal using the portal's `hasOwnLiveSubscription` convention and a consistent user read, then read the existing `subscription_types` setting consistently. The effective tier must allow `/paid-social`, `/marketing/paid-social`, `*`, or the existing tier convention of an empty allowlist. An explicitly restricted viewer `allowedPages` list is also respected. Missing/malformed tier configuration denies; the legacy portal helper's grant-all-on-error behavior is deliberately not used. No catalog/tier changes are made.

The organization field has no setter route and no migration. Nothing is enabled by this change. A later, separately authorized pilot may set the field on xCures only. A development synthetic organization needs the same flag, membership, page entitlement and connected-account metadata; provider fixtures exist only in Jest.

## HTTP contract

All responses, including authentication failures, set `Cache-Control: no-store`.

### `GET /api/ads/dashboard/access`

No query parameters. Authenticated, eligible portal requests return `200 {"allowed":true}`. Flag, org, role or page denial returns `200 {"allowed":false}` without credential resolution or provider requests. It does not disclose the organization, accounts or denial reason.

### `GET /api/ads/dashboard?range=7&channel=google`

Both parameters are required, exactly once as scalar strings:

| Parameter | Values |
| --- | --- |
| `range` | `7`, `14`, `30` |
| `channel` | `google`, `meta`, `linkedin`, `stackadapt` |

Unknown keys, account/customer/tenant/owner overrides, arbitrary queries, arrays and unsupported values return 400. Each request addresses only its selected channel.

Successful envelope, including partial reports, is HTTP 200:

```ts
{
  channel: 'google' | 'meta' | 'linkedin' | 'stackadapt';
  range: 7 | 14 | 30;
  asOf: string; // ISO UTC request timestamp
  status: 'complete' | 'partial' | 'not_connected';
  truncated: boolean; // more than 20 authorized accounts
  accounts: Array<AccountReport | AccountError>;
}
```

`not_connected` means no eligible connected accounts for this channel (or no usable StackAdapt token), with `accounts: []`. `partial` means at least one account/section failed, an account disappeared during the request, ambiguity, or an account/page bound was reached. No partial result is represented as complete.

```ts
type Metrics = {
  spend: number | null;           // major units in this account's currency
  impressions: number | null;
  clicks: number | null;
  conversions: number | null;
  conversionValue: number | null;// same currency as spend
  ctr: number | null;             // clicks / impressions, fraction, not percent
  cpa: number | null;             // spend / conversions
  roas: number | null;            // conversionValue / spend, ratio
};
type Row = Metrics & { id: string; name: string | null };
type Section = {
  status: 'complete' | 'partial';
  rows: Row[]; // at most five; totals use ALL successfully normalized campaign rows
  error?: 'pagination_incomplete' | 'invalid_response' |
          'reauthorization_required' | 'timeout' | 'unavailable';
};
type AccountReport = {
  accountId: string;              // provider id; LinkedIn URNs become numeric ids
  currency: string;               // three-letter account currency
  timezone: string;               // IANA reporting zone; LinkedIn is UTC
  startDate: string;              // YYYY-MM-DD, inclusive
  endDate: string;                // YYYY-MM-DD, inclusive
  asOf: string;                   // fetch timestamp, retained on cache hits
  conversionLabel: string;       // explicit provider conversion definition
  status: 'complete' | 'partial';
  totals: Metrics;                // campaign slice only; NEVER campaign + creative
  campaigns: Section;
  creatives: Section;
};
type AccountError = {
  accountId?: string;             // stored connection id; omitted for connection ambiguity
  status: 'error';
  error: 'reauthorization_required' | 'metadata_missing' | 'invalid_response' |
         'timeout' | 'ambiguous' | 'not_connected' | 'unavailable';
};
```

Accounts and currencies remain separate; there is no channel-wide monetary sum. A failure for one account does not discard successful accounts. A failed creative report preserves campaign totals; a failed campaign report leaves campaign totals null and can still return creatives. Errors are fixed codes; raw provider/storage errors, credentials, response bodies and request objects are never returned or logged by the dashboard.

HTTP errors are `400 {error:"invalid_query"}`, `403 {error:"forbidden"}` and `503 {error:"unavailable"}` (or a safe typed dashboard code). Missing/invalid portal tokens use the existing middleware's 401 `{message, code?}` contract. Non-portal authenticated sessions receive 403 even at `/access`. A failed authorization read fails closed; no stale-cache fallback is used.

## Account selection and revocation

Discover only the caller's own and explicitly org-shared accounts through `connectedAccountsDb`. Each candidate is reloaded using `getAccountWithOwnerConsistent`, which returns the source membership and exact platform/account row from **one** consistent user snapshot. The source owner must still belong to the same org; a teammate's row must still have `sharedWithOrg === true`. A connection carrying `config.org_id` must match that org. Meta/LinkedIn rows must be ad accounts.

Recheck viewer access at the start of a request and again before returning, and each connection's source membership/sharing before serving that account and again before returning. Disconnects, unsharing and organization changes discard cached data. There is no fallback to another account, legacy Meta `adAccount`, centralized shared Meta token, or global-admin credentials. Account metadata IDs are verified against the selected account. Concurrent revocation after the final read is the ordinary non-transactional read boundary; no distributed lock is introduced.

## Provider reads and credentials

| Channel | Credential path and allowed token save | Fixed reports |
| --- | --- | --- |
| Google | Emma `GoogleAdsService.getAccountCredentials`, supplied the exact revalidated owner row; normal refresh; `updateAccountTokens(owner, 'google_ads', {access_token, token_expires_at}, storedAccountId)` | v24 `googleAds:search`: metadata from `customer`; aggregate `campaign` and `ad_group_ad` GAQL; explicit date predicate; stored linked manager in `login-customer-id` |
| Meta | Emma's selected-account refresh/scope getter, extracted as `getSelectedMetaAdsCredentials` and shared with the class; normal `fb_exchange_token`; `updateAccountTokens(owner, platform, {access_token, token_expires_at}, storedAccountId)` | v25.0 `act_<id>` metadata, then `act_<id>/insights` at campaign and ad levels |
| LinkedIn | Emma `getLinkedInAdsCredentials`, extracted into a shared leaf module; exact stored ID (numeric or sponsoredAccount URN); normal refresh; `updateAccountTokens(owner, 'linkedin_ads', {access_token, refresh_token, token_expires_at}, storedAccountId)` | Configured LinkedIn API version; `adAccounts/<id>` currency, `adAnalytics` scoped exclusively by sponsored account with CAMPAIGN and CREATIVE pivots |
| StackAdapt | Existing org-bound resolver from #4428, constrained to the revalidated row; no refresh/save | Existing query-only `runStackAdaptAction`: `list_advertisers`, `campaign_stats`, `creative_stats` |

These exact refresh-token saves are the **only writes**. Fresh credentials perform no saves. A failed exchange/save yields localized `reauthorization_required`; Meta's strict dashboard path does not continue on the old token after a failed refresh-save. Default Emma behavior outside the dashboard is preserved. Jest exercises the real getters with mocked network, application-credential and storage boundaries and asserts exact owner/platform/account/payload saves and exchange endpoints.

StackAdapt never calls a provider without a resolved token. Multiple eligible connections fail closed. A configured `config.advertiser_id` must match exactly one advertiser in a complete listing; otherwise exactly one advertiser must be visible. A continuation/malformed listing or ambiguous selection refuses stats. The existing resolver is still responsible for org binding and decrypt-to-owner validation.

## Dates, metrics and bounds

- Read the last N **complete calendar days** in the account's reporting zone, excluding today. Calendar arithmetic follows local dates, including DST/month/year boundaries. Google and Meta zones/currencies come from account metadata. LinkedIn adAnalytics uses UTC reporting dates. StackAdapt requires explicit `config.timezone` and `config.currency`; neither is inferred.
- Google micros are divided by 1,000,000. Meta insight spend and LinkedIn local-currency costs are already major units. StackAdapt reuses its existing normalized spend.
- Conversion definitions: Google `conversions` / `conversions_value`; Meta **purchase only** / purchase action value (never sums overlapping action types); LinkedIn `externalWebsiteConversions` / `conversionValueInLocalCurrency`; StackAdapt `conversions`, with conversion value/ROAS unavailable.
- Ratios are calculated from sums, never averaged from provider CTR/CPA/ROAS. Missing/malformed numeric values and zero denominators produce null. If any campaign summand is missing, that aggregate metric is null. Empty reports have null totals. Provider-attributed conversions are not cross-provider attribution or deduplicated business revenue.
- Top five independently per campaign/creative section: conversions when any positive conversion exists, otherwise clicks; deterministic ID tie-break. Names are optional, capped at 300 characters. LinkedIn returns pivot URNs with null names rather than unbounded entity lookups.
- At most 20 eligible accounts per request. Discovery stops at the 21st eligible connection (enough to mark `truncated`), so a larger organization does not pay consistent reads for the rest. Reporting requests use 10-second network timeouts, redirects disabled, and a shared 30-second reporting deadline per account. Axios responses are capped at 2 MiB. Credential exchanges retain existing limits: Google 60 seconds, Meta 15 seconds, LinkedIn bounded to 10 seconds. Database/application-credential reads retain their existing SDK timeout/retry behavior. Accounts are processed sequentially under one 45-second request budget for provider reads: an account's reporting deadline is the smaller of 30 seconds and what is left of that budget, and an account that cannot start before the budget is spent is returned as `{status:'error', error:'timeout'}` with the report `partial` (never as zeros). Credential exchanges and database reads are outside the budget, so a request can run past 45 seconds by one account's credential time.
- Google/Meta/LinkedIn: at most five pages per section and 1,000 retained rows per page. Google's API uses a fixed larger page size; a page above 1,000 is explicitly partial and only the first 1,000 contribute. Repeated cursors/duplicate entities, missing continuation cursors, malformed pages/rows, timeout or page limits mark partial. Provider `next` URLs are never followed; only validated opaque cursors enter fixed endpoints.
- StackAdapt: its existing ten pages of 100 records, with the dashboard requiring pagination evidence. The same 30-second reporting deadline bounds its fetches. Truncation propagates as partial.

## Cache, rollback and limitations

The only dashboard storage is a bounded process-local cache: at most 200 **complete normalized account reports**, TTL 15 minutes. Its partition includes org, viewer, channel, connection owner, stored account ID, a SHA-256 connection/config/revision digest, range and actual local date bounds. Credentials are not stored in cache entries or plaintext keys. Local midnight invalidates the old date range; failures/partial reports are never cached. Cache freshness does not replace authorization. `asOf` on each cached account remains its original fetch time.

Rollback: setting the existing org field to false (or removing it) denies both endpoints on the next consistent gate and clears that viewer's cached reports. Any future production flag change needs its separate authorization; this implementation makes none. Removing the route mount/reverting this local diff is the code rollback. Restarting the process drops cache. There is no backfill, migration, new table/env var, or report-data cleanup. Normal OAuth refresh saves are intentionally durable; do not restore obsolete rotated tokens during rollback.

Limitations: all provider responses in validation are mocked; no live provider, secret, production or server access was used. StackAdapt's inherited GraphQL schema is explicitly unverified in its existing module and its connect flow currently does not populate currency/timezone. Such a connection returns `metadata_missing` until authorized metadata exists; the dashboard does not write it. LinkedIn uses provider UTC, not the viewer's timezone. Report counts/revenue reflect each provider's definition and attribution. Conservative bounds may require a future purpose-built pagination/export API for large accounts. Cache is per process, with no distributed invalidation; every process independently rechecks access and sharing before serving. No frontend or catalog wiring is included.

## Local verification

Tests are `backend/src/__tests__/eng3414.*.test.ts`, plus the directly affected existing org-sharing, StackAdapt and Meta refresh suites. The endpoint tests invoke the Express middleware stack directly without binding a socket. TDD red runs covered access/cache, normalizers/dates, real credential saves, providers, routes and StackAdapt boundary handling before their implementations. Mutation checks temporarily alter production guards, run the focused suites, and restore every source file; no mutation is retained.

Verification results (local, 2026-12-17):

- 106 dashboard tests across seven focused suites; 106 tests across eight affected existing suites; all pass (212 total).
- Scoped TypeScript syntactic/semantic diagnostics: zero across 23 changed/new files, including the modified application/Emma call sites. The final service-only adjustment was also checked separately.
- 21/21 deliberate mutations detected: strict flag, production allowlist, roles, source membership, sharing, cache TTL, forged query rejection, micros, ratios, complete-day cutoff, Meta conversion overlap, linked manager, advertiser ambiguity, no-store, Google save owner, LinkedIn save account, Meta save failure, shared refresh singleflight, consistent source snapshot, cache capacity, and page ceiling.
- `git diff --check` clean. No commits or external actions. The eight existing suites emit a Jest worker-cleanup warning despite passing; the seven dashboard suites exit cleanly. No full build or live-provider compatibility claim.

Run the focused tests from the repo root with:

```sh
node backend/node_modules/jest/bin/jest.js --config backend/jest.config.js --runInBand --testPathPattern='eng3414\.'
```
