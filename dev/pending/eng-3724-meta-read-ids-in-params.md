## ENG-3724: a Meta read uses the campaign or ad set id wherever the client put it (2026-12-25)

`meta_ads_read` ignored `campaign_id` inside `params` and `adset_id` (Meta's own name), and listed the whole account as "complete list". `withMetaReadIds` in `zomaSplitAdsTools.ts` now moves these ids to where the read looks for them, and refuses two different ids for the same thing. Zoma only; Emma and the write tools are unchanged.
