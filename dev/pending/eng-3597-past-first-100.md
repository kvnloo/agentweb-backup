## ENG-3597: Zoma accepts Pages, catalogs and pixels past an ad account's first 100 (2026-12-23)

- Before using a Page, Instagram account, catalog, feed, feed rule or pixel, Zoma checks that the ad account has it. Those checks read only Meta's first 100, so an agency with more got a wrong refusal. They now read every page, and `meta_list_catalogs` lists every catalog.
- An account with fewer than 100 costs no extra reads.
- For a new check of this kind, use `readAllPages` in `backend/src/mcp/metaToolkitPaging.ts`.
- A catalog list answer without a list is now a failed read, not "no catalogs" (same check as ENG-3543 in #4713).
