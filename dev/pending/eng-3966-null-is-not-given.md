## ENG-3966: a setting sent as null no longer becomes the word "null" (2026-12-28)

- `zoma_custom_audiences`: a setting in `source` or `params` that is `null` counts as not given (`objectArg` in `metaToolkitAudiences.ts`). Before, `url_contains: null` made an audience of people whose page address contains "null", `event: null` asked Meta for an event "null", and a null name or description was stored as "null".
- `ads_library_search`: `search_terms: null` sends no search terms.
- An empty text still clears a description. No texts changed.
