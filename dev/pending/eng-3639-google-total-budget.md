## ENG-3639: a Google total budget is not a daily budget (2026-12-24)

- Google Ads has daily budgets (`period` DAILY, `amount_micros`) and total budgets for the campaign's dates (`period` CUSTOM_PERIOD, `total_amount_micros`). Zoma read only `amount_micros`. For a total budget that is missing, so enabling was refused with an unclear message, or 0, so enabling passed the spend limit.
- `google_ads_write` and `youtube_ads_write` now read both. Enabling is allowed only when the whole total is within the daily limit; the preview says the amount is a total. BUDGET UPDATE and CAMPAIGN CREATE on a total budget are refused.
- Not seen live: no total budget exists in AgentWeb's own account. The two new fields were read there without an error. Which of the two forms Google returns is not known, so tests cover both.
- Not changed: the reads (`serving_chain`, `youtube_ads_read`, the measurement report) still show only the daily amount.
