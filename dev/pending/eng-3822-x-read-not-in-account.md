## ENG-3822: an X Ads read names a campaign or line item that isn't in the account (2026-12-26)

- X answers a list or stats read for an unknown id like one for an empty campaign: no rows, or metrics that are all null. `x_ads_read` now looks up the requested campaign and line item ids that came back without rows or numbers (`with_deleted=true`, `with_draft=true`), and names the ones X doesn't have in `campaign_ids_not_in_account` / `line_item_ids_not_in_account` and in `note`.
- One extra X call, only when an id came back empty. If it fails, the read fails. If its list is cut off, nothing is called missing. Stats of promoted posts and funding instruments are not checked.
