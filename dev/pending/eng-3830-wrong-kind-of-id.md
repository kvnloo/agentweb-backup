## ENG-3830: a campaign id sent as an ad or ad set id is refused (2026-12-26)

- Meta archives, deletes, copies or updates whatever has the id. `meta_ads_delete` DELETE AD with a campaign's id gave the preview `DELETE AD "<campaign name>"`.
- `readOwnedMetaNode` now also asks for a field the other two kinds don't have (`objective`, `campaign_id` + `bid_strategy`, `adset_id`). Meta answers "nonexisting field" for another kind, and that counts as not found.
- An UPDATE asks the same when its target can't be read back. If that read fails too, the preview goes on as before.
- AD COPY: a top-level `ad_set_id` is now the destination. It was dropped, so the copy landed in the ad's own ad set.
