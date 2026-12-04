## ENG-3241: Settings no longer says "Reconnect required" for ad-account access refusals (2026-12-03)

For `ads_scope_tier: 'asset'` the app permission is granted but the ad account has not given the person
access, so reconnecting the same login cannot fix it. `GET /api/oauth/connected-accounts` now labels that
row "Ad account access needed — ask an admin to add you in Meta Business Settings" only when the
asset-access warning is the one returned (declined permissions or a failed permissions check outrank it)
and the stored token is not expired; otherwise it still says "Reconnect required". The row stays
`disconnected`. The twice-daily sweep now re-checks the tier on every denied probe and saves a definitive
answer that differs, so the label follows Meta when the missing grant changes.
The same row, and no other, carries `ad_account_access_needed: true`; the customer portal words its badge
and teammate hint from that field instead of matching the label. The field is omitted otherwise.
The customer portal has to keep this label on org-merged rows (separate portal PR).
