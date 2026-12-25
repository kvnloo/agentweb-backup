## Zoma: Meta product catalogs on for customers (2026-12-25)

Meta App Review granted `catalog_management` and `business_management` to the AgentWeb Meta app (1842366079956363) on
2026-12-25. This replaces "Who gets them now" and "Scopes on connect" in the ENG-3226 note of 2026-12-08.

- **Who gets the 32 tools:** everyone. `ZOMA_META_CATALOGS=off` (or false, 0, no) is the kill switch and goes back to
  AgentWeb admins and users with `zomaMetaCatalogs`. It takes effect on restart; no other setting is needed.
- **Held back from app directories in review:** a caller connected from claude.ai or ChatGPT does not get them, so the
  reviewers see the list they scanned. `DIRECTORIES_IN_REVIEW` in `zomaDirectoryClients.ts` now holds back LinkedIn Ads
  and catalogs together: remove a directory from it once its verdict is in.
- **When the permissions are asked for:** only by the reconnect link a catalog tool answers with on a connection that
  has not granted them (signed state claim `catalogs: 1`, kept when a failed page offers the link again). Zoma's normal
  connect link and the portal's do not ask, so people who never use catalogs are not asked for access to their business.
  Admins are treated the same. Every existing customer reconnects Meta once before the first catalog use.
- **Every change is previewed:** the 10 catalog tools that create or edit (products, product sets, catalogs, feeds,
  uploads, feed rules) used to apply on the first call, while Zoma says every change is previewed. They now take
  `confirm` + `preview_token` like the deletes, through one guard (`metaCatalogGuard.ts`). A preview shows old → new
  values and is void once those values change on Meta. An edit that changes nothing answers `NO_CHANGE`.
- **Readiness:** all 17 catalog changes run `assertZomaWriteReady` in the gateway, like ads and audience changes. No
  plan is needed: only making ads live is paid.
- **Two wrong answers fixed:** a list with one row said "Only the first 25 rows were read" (Meta sends a next page link
  when there is none), and a product link was a MISMATCH because Meta adds a trailing slash.
- **Testing:** env1 runs a separate dev Meta app, so real catalog calls are tested on prod.
