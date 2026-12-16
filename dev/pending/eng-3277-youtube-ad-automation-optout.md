## ENG-3277: YouTube ad create opts out of Google's automatic video and text generation (2026-12-16)

- A Demand Gen video responsive ad has `GENERATE_VERTICAL_YOUTUBE_VIDEOS`, `GENERATE_SHORTER_YOUTUBE_VIDEOS` and `GENERATE_LANDING_PAGE_TEXT` on by default ([Google's table](https://developers.google.com/google-ads/api/docs/assets/asset-automation-settings)), so it could serve video cuts or text the user never approved. `youtube_ads_write` CAMPAIGN CREATE now sends `OPTED_OUT` for all three on the `AdGroupAd`, says so in the preview, and the read-back reports MISMATCH if any is not opted out.
- v26 also turns `OVERLAY_TEXT_ON_VIDEOS` on by default. It is not in the v24 enum: add it to `YOUTUBE_OPTED_OUT_AUTOMATIONS` in the same change that moves to v26 (ENG-3283).
- Unverified: nothing has run against a real account. The live check must confirm that Google accepts the opt-outs on create and returns them on `ad_group_ad.ad_group_ad_asset_automation_settings`.
