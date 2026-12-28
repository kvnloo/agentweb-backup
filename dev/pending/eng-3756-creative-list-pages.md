## ENG-3756: Zoma lists a large account's Meta creatives in pages (2026-12-25)

- `meta_ads_read` with AD_CREATIVE LIST returned every creative in one answer: 2 MB for an account with 1,590. Over 60,000 characters it now answers in pages of short rows (id, name, status, type, title), with the total and an `after` cursor for the next page. A list that fits is answered as before.
- The paging is in `mcp/metaToolkitCreativeList.ts` and only Zoma uses it. Emma's list is unchanged.
- Each page reads the whole library from Meta again, because Meta's own cursors can't be set to a size in characters.
