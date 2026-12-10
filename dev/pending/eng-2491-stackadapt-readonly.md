## ENG-2491: StackAdapt read-only reporting tool (2026-12-10)

**What shipped (dark).** `call_stackadapt_reporting_api` (readOnly) with actions `list_advertisers`, `list_campaigns`,
`campaign_stats`, `line_item_stats`, `creative_stats`. One body (`backend/src/services/stackadapt/stackadaptTool.ts`),
registered for Emma (`emma/stackadaptTools.ts`) and MCP (`mcp/server/stackadaptReportingTool.ts`).

**Read-only by construction.** `stackadaptGraphqlClient.ts` only POSTs to `https://api.stackadapt.com/graphql`, and
`assertQueryOnly` refuses any document that is not made only of `query` operations and fragments (mutation,
subscription, SDL, unparseable) before `fetch` is called. The model never writes GraphQL: it picks an action enum,
and the documents are fixed strings in `stackadaptReporting.ts`.

**Token storage and scope.** Stored like Smartlead: a `connected_accounts` row (`platform: 'stackadapt'`,
`account_id: stackadapt-<userId>`), token encrypted in `config.access_token` (covered by `redactAccountSecrets`),
org-bound: when the connector has an org, connect saves `sharedWithOrg: true` (new `createAccount` option
`shareWithOrg`) and records `config.org_id`; with no org the row is private (`resetSharing`). `resolveStackAdapt`
uses the caller's own row only when its `org_id` equals the caller's current org (or both are empty: no org on the
row and none on the caller), read consistently (`getUserByIdConsistent`); an own row bound to another org, or one
with no `org_id` while the caller now has an org, is skipped, including for its owner. A teammate's row (from
`getAccountsWithOwnerIncludingOrgShared`) is used only when its `org_id` equals both the caller's and the
connector's current org, so leaving or switching org cuts off the connector and former teammates alike, with no
write. A skipped row stays stored until its connector disconnects it. Several usable teammate rows are refused as ambiguous; the ciphertext must decrypt to its owner. Token is never
logged (`scrubStackAdaptSecrets`) or returned.

**Ships dark.** Offered only when `hasStackAdaptConnection(userId)`: Emma via `agentModeService.getFilteredTools`
(`applyConnectionGatedTools` adds or removes it by `function.name`, the wire-format definition, and keeps the turn's
`allowedToolNames` in step; it is also in `SKILL_ONLY_TOOL_NAMES` so the `__other_skills__` pool never offers it); MCP via
`toolDiscovery.connectedToolNamesFor` in `tools/list` and `emma_search_tools`. Calling it by name without a
connection returns `not_connected` with no request made. Blocked for share-link visitors.

**Endpoints (for a future portal Settings card; no UI in this repo).**
- `POST /api/oauth/stackadapt/connect` body `{ "api_token": "..." }` → lists advertisers, then stores. 200
  `{ success, account (redacted), advertiser_count, warning? }`; 400 bad input; 409 a teammate already connected
  StackAdapt for the org (checked before any outbound call, nothing stored); 422 rejected token; 429; 502.
- `POST /api/oauth/stackadapt/validate` → re-lists advertisers with the org's saved token. 200
  `{ valid, advertiser_count?, shared_by_teammate? }`; 404 not connected; 409 ambiguous/unreadable.
- `DELETE /api/oauth/stackadapt/disconnect` → removes the org's connection when the caller is its connector or an
  org owner/admin (`org:accounts:manage`, consistent reads); otherwise 403.
- Connection status for the card: the existing connected-accounts list (`platform: 'stackadapt'`).

**UNVERIFIED until a real token.** StackAdapt's GraphQL reference is behind a login, so every schema name is
assumed (listed in the header of `stackadaptReporting.ts`): Bearer auth; `first`/`after`/`nodes`/`pageInfo`;
`advertisers`; `campaigns(filterBy: { advertiserIds })` with `campaignStatus { state }`, `advertiser`;
`campaignDelivery` / `lineItemDelivery` / `adDelivery` with `date: { from, to }`, `filterBy`, `granularity: TOTAL`,
`dataType: TABLE`, `... on <X>DeliveryOutcome { records(first, after) { nodes { ... } pageInfo } }` (stats read 100
records per page, at most 10 pages; past that the answer has `truncated: true`); entity keys `campaign`/`lineItem`/`ad`;
`metrics { cost impressions clicks ctr conversions cpa }`; GraphQL error codes `UNAUTHENTICATED`/throttling. First
step with a token: run an introspection query and correct that file. "Line item" may be StackAdapt's "campaign group".
