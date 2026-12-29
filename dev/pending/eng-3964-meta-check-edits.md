## ENG-3964: Meta also checks an edit before Zoma shows the preview (2026-12-28)

ENG-3961 lets Meta check new campaigns, ad sets and ads with `validate_only` before `meta_ads_write` shows the preview. Edits now get the same check, because Zoma previewed edits that Meta refuses, such as an ad set budget of $0.50 a day. A change of only the status is not checked. Nor is any edit of an object that is ACTIVE or whose status can't be read: a check uses up Meta's one edit per 30 seconds, and a pause right after it would be refused.

`metaService.checkOnly(write, editId)` runs the normal update. While it runs, only GETs and a POST to that one object leave the server, and the POST always carries `validate_only`.

Meta limits how close together two edits of one object can be (613/4841018, "1 calls per 30 seconds"), and a check counts as an edit. When a confirm meets this limit, `metaToolkitBackoff.ts` waits 20 seconds and sends the edit once more. No other rate limit on a change is sent again. When the check itself is limited, the preview comes at once, without the check.
