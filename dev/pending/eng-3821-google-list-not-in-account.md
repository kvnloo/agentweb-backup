## ENG-3821: Zoma says when a Google campaign or ad group isn't in the account (2026-12-26)

- Google answers a list for an unknown campaign or ad group with the same empty list as for an empty one. When `google_ads_read` LIST (AD_GROUP, KEYWORD, AD, CAMPAIGN_CONVERSION_GOAL with a campaign) or `youtube_ads_read` (AD_GROUP LIST, AD LIST, REPORT with a campaign) gets no rows, it now asks Google whether the parent exists, and refuses with its name when it doesn't. A YouTube read of another campaign type says which type it is.
- One extra Google call, only on an empty answer. If that call fails, the read is reported as failed. Emma's tools are unchanged.
