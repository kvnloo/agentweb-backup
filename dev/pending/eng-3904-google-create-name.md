## ENG-3904: a name that is too long is refused before the preview of a new Google object (2026-12-27)

`google_ads_write` `CREATE` checks the name like a rename does: at most 255 characters for a budget, campaign or ad group, 128 for an asset group (Google's own limits; `nameFits` in `mcp/googleToolkitWrites.ts`).
