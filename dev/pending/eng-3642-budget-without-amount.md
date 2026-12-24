## ENG-3642: a Google budget that comes back without its amount (2026-12-24)

- `youtube_ads_read` DIAGNOSE read a missing amount as 0 and said "daily budget is 0". It now says UNVERIFIED, unless the campaign delivered today or something else blocks it.
- `google_ads_write` refuses CAMPAIGN CREATE on such a budget, and turning anything on that spends from it. The preview showed "NaN USD/day" before.
- A budget read-back without the amount no longer adds `amount: "NaN USD"` to the UNCONFIRMED result.
