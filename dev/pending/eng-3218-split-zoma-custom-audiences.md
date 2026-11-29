## ENG-3218: Split zoma_custom_audiences into read / write / delete tools (2026-11-28)

The external Zoma manifest lists `zoma_audiences_read` (LIST, GET, LIST_AD_SETS; readOnlyHint),
`zoma_audiences_write` (CREATE, UPDATE, ADD_USERS, REMOVE_USERS, EXCLUDE_CUSTOMERS) and
`zoma_audiences_delete` (DELETE; destructiveHint) instead of `zoma_custom_audiences`, so no
advertised Meta audience tool mixes reads and writes (Claude connector directory). The split
reuses the ENG-3193 mechanism (`backend/src/mcp/zomaSplitAdsTools.ts`): action-set check, then the
unchanged audience executor with its preview → confirm guard. The legacy name still dispatches.
