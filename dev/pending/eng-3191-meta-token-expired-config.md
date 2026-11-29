## ENG-3191: Expired Meta token classified as config, not bug (2026-11-28)

`classifyToolFailureType` now maps "access token has expired and could not be refreshed" / "please reconnect your <provider> account" to `config`, so expired OAuth grants stop filing tool-bug clusters (get_meta_ads_metrics 27%).
