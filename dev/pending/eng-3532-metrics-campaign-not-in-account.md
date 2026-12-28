## ENG-3532: get_meta_ads_metrics says when a campaign is not in the ad account (2026-12-22)

- Through Zoma, a campaign of another ad account came back as "Total Spend $0.00". The answer now names it (`campaign_ids_not_in_account`, and a sentence in `message`), using the lookup ENG-3531 added to `zoma_ads_report`.
- The check runs in the gateway (`noteCampaignsNotInAccount`), because the handler is shared with Emma. It costs one Meta call, and only when Meta listed fewer campaigns than were asked for.
- The check is sent once (`fetchOnce`), also for `zoma_ads_report`. When Meta's rate limit stopped only the check, the finished numbers were thrown away for a "rate limited" answer; now they come back with `campaign_ids_not_checked`.
