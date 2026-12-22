## ENG-3531: Meta reports are empty for another account's campaign (2026-12-22)

Meta's `/insights` with a `campaign.id` filter returns no rows, and no error, for a campaign of another ad account. That looks exactly like a campaign without delivery. `zoma_ads_report` now asks `/act_<id>/campaigns` about requested ids that have no row. Archived and deleted campaigns are only listed there when `effective_status` asks for them. `get_meta_ads_metrics` still has the same problem.
