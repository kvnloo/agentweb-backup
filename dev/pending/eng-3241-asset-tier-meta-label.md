## ENG-3241: Settings no longer says "Reconnect required" for ad-account access refusals (2026-12-03)

For `ads_scope_tier: 'asset'` the app permission is granted but the ad account has not given the person
access, so reconnecting the same login cannot fix it. `GET /api/oauth/connected-accounts` now labels that
row "Ad account access needed — ask an admin to add you in Meta Business Settings". The row stays
`disconnected`. The customer portal has to keep this label on org-merged rows (separate portal PR).
