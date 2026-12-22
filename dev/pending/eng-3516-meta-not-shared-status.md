## ENG-3516: zoma_status names the admin fix when no Meta ad account was shared (2026-12-22)

When every connected Meta ad account is asset tier (`ads_scope_tier: 'asset'`), `getZomaReadiness` sets
`meta.reason = 'meta_ad_account_not_shared'` with `not_shared_account_ids`. The status text says an admin has to add the
person in Meta Business Settings and that reconnecting does not help. The connect link stays, offered only for connecting
a different ad account. One account that a reconnect can fix keeps the old answer.
