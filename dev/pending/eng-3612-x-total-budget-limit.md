## ENG-3612: raising an X total budget that no daily budget caps gets the 2x limit (2026-12-23)

- `x_ads_write` UPDATE with `total_budget` skipped the spend limit. It now applies the limit's change ratio when neither the line item, its campaign nor the same call has a daily budget. Meta and LinkedIn already do this for lifetime budgets.
- Nothing changes when a daily budget caps the spend. The refusal reuses the existing text with `total_budget` as the field name.
