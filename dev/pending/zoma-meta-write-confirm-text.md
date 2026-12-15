## Zoma meta_ads_write no longer advertises Emma's params.confirm (2026-12-16)

- Zoma's `meta_ads_write` schema is built from Emma's `call_meta_marketing_api` definition. `narrowDefinition`
  (`backend/src/mcp/metaToolkitManifest.ts`) already replaced the top-level `confirm`, but the nested
  `params.confirm` kept Emma's text: "Does nothing on its own… approval-deck UI… See MANDATORY TARGET
  CONFIRMATION above". That contradicted the tool description (confirm=true + preview_token runs the write)
  and named a section Zoma does not have. OpenAI's ChatGPT app scan flagged `meta_ads_write` for human review.
- `params.confirm` was already inert in code (adsApis.ts ignores it as a trust signal), so it is now deleted
  from the Zoma schema. Emma's own definition is unchanged.
- If more Emma params are reused on Zoma, scan the live `tools/list` for Emma-only wording
  (approval-deck, MANDATORY, list_connected_accounts) before a store submission.
