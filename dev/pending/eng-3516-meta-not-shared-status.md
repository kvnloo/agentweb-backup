## ENG-3516: zoma_status names the admin fix when no Meta ad account was shared (2026-12-22)

When every connected Meta ad account is asset tier (`ads_scope_tier: 'asset'`), `getZomaReadiness` sets
`meta.reason = 'meta_ad_account_not_shared'` with `not_shared_account_ids` and creates no Meta connect link. The status
text is the ads tools' own message (`META_ADS_ASSET_ACCESS_MESSAGE`): an admin has to add the person in Meta Business
Settings. One account that a reconnect can fix keeps the old answer.
