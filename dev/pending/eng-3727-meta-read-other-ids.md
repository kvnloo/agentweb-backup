## ENG-3727: a Meta read no longer ignores an id and answers for the whole account (2026-12-25)

`meta_ads_read` still listed the whole account for `campaign_ids`, `params.id`, `params` sent as text, and an id that list doesn't use (`ad_id` on an ad list, `ad_set_id` on a campaign list). `withMetaReadIds` in `zomaSplitAdsTools.ts` now uses the id when it is clear and otherwise refuses the call before Meta is asked. Zoma only; Emma and the write tools are unchanged.
