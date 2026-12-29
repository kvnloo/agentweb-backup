## ENG-3968: a null setting no longer gets a Meta edit or list refused (2026-12-28)

- Some agents send `null` for a setting they don't use. A Meta edit with `status: null`, and a list with `limit: null`, were refused.
- In an edit of a campaign, ad set or ad, a `null` in `params` now counts as left out. An edit with only `null` settings is refused as an empty one. A `null` inside `targeting` is passed on unchanged.
- Still refused: a setting name Zoma doesn't know, also with `null`, and `end_time: null`, because it can mean "remove the end date".
- `limit: null` in the Page, Instagram, Ad Library and catalog lists gives the default list, and `search_page_ids: null` in an Ad Library search counts as left out.
- Not changed: creates, the tools for Google, YouTube, LinkedIn and X, and the other Meta reads (activity log, experiments, signals, opportunity score, learning phase). Existing contract tests of most of those reads expect a `null` to be refused.
