## ENG-3933: pixel stats say has_next only when there is more (2026-12-28)

Meta answers `/{pixel}/stats` with the whole window at once and still names a next page, which is empty (checked on our own pixel for 1, 3, 7 and 28 days). `ads_get_dataset_stats` passed that on as `has_next: true`, although it takes no cursor. It now looks at that page once (`hasRowsAfter`, `mcp/metaToolkitSignals.ts`), so a stats read costs one more Meta call. A complete answer always says `has_next: false`, also when Meta sends no paging section.
