## ENG-3193: Split Zoma catch-all read/write tools (2026-11-28)

- Claude's connector directory rejects an MCP tool that accepts both read and write operations. Zoma listed two:
  `call_meta_marketing_api` and `call_google_ads_api`.
- The external Zoma manifest now lists them as three tools each, mirroring the X split (`x_ads_read` / `x_ads_write`):
  - `meta_ads_read` (LIST, GET, PREVIEW, SEARCH, GET_MATCH_QUALITY; `readOnlyHint`), `meta_ads_write` (CREATE, UPDATE,
    COPY, creative uploads), `meta_ads_delete` (ARCHIVE, DELETE; `destructiveHint`).
  - `google_ads_read` (LIST, LOCATION SEARCH; `readOnlyHint`), `google_ads_write` (CREATE, UPDATE, ADD, ADD_NEGATIVE,
    UPLOAD), `google_ads_remove` (KEYWORD REMOVE; `destructiveHint`).
- `mcp/zomaSplitAdsTools.ts` holds the name → action-set table. The gateway checks the action against the called tool's
  set (an out-of-scope action is refused before any account lookup, upstream call or metering), then runs the call as the
  legacy tool through the unchanged dispatch, so every write still goes through the same preview → confirm guard.
  Metering, aw_ key scope checks and the Databricks gate use the advertised name.
- The legacy names still dispatch for existing clients but are not listed. Emma's agent-mode registry still registers and
  calls them; Emma-internal tables (`bridgeToolClassification`, `toolRestrictionProfiles`, scheduled-report access) are
  unchanged because the new names exist only on the external Zoma gateway.
- The Databricks tool view no longer narrows `call_meta_marketing_api` (no longer listed); the read tools pass through it
  as read-only tools.
- Still mixed and out of scope here: `zoma_custom_audiences` (LIST/GET + CREATE/DELETE...) and `zoma_report_schedule`
  (GET + UPDATE/PAUSE/...). `eng3193.zomaSplitAdsTools.test.ts` pins them as the only mixed tools; each needs its own
  split before the directory accepts Zoma. `zoma_report_schedule` is named in the report emails, so its split touches
  customer copy.
