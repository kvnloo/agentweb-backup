## ENG-3640: reads of a Google campaign with a total budget (2026-12-24)

- `youtube_ads_read` DIAGNOSE and `serving_chain` read only `campaign_budget.amount_micros`. A total budget (`period` CUSTOM_PERIOD) keeps its amount in `total_amount_micros`, so DIAGNOSE said "daily budget is 0" and `serving_chain` said UNVERIFIED or BLOCKED_BY_BUDGET. Both now use the total.
- `youtube_ads_read` CAMPAIGN LIST gives `total_budget` for such a campaign and `daily_budget: null`.
- Not changed: `getCampaignDelivery` in `googleAdsService.ts` still counts a total budget as no budget, so the zero-delivery check skips that campaign.
