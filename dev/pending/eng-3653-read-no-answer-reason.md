## ENG-3653: Zoma records when Meta never answers an ads read (2026-12-24)

`meta_ads_read`, `list_meta_ads_campaigns`, `get_meta_ads_metrics` and `call_meta_ads_insights_api` return a failed result when Meta never answers. Their failed-call row had no reason, or said Meta refused the read. It now says `timeout`, `network_error`, or `no_response` where Meta's SDK doesn't say how the call ended. A failed insights read also returns that `errorCode` to the caller. Messages and billing are unchanged.
