## ENG-3964: Meta also checks an edit before Zoma shows the preview (2026-12-28)

ENG-3961 lets Meta check new campaigns, ad sets and ads with `validate_only` before `meta_ads_write` shows the preview. Edits now get the same check, because Zoma previewed edits that Meta refuses, such as an ad set budget of $0.50 a day. A change of only the status is not checked, so a pause never waits.

`metaService.checkOnly(write, editId)` runs the normal update. While it runs, only GETs and a POST to that one object leave the server, and the POST always carries `validate_only`.

Meta took two edits of one ad set and refused the third within 30 seconds (613/4841018), and a check counts as an edit. When the check is limited, the preview goes on without it.
