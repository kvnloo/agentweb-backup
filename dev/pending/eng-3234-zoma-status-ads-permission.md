## ENG-3234: zoma_status offers a Meta reconnect when the ads permission is missing (2026-12-03)

- A Meta connection whose `granted_scopes` lacks `ads_management` (or has none recorded) reads fine, but the write gate (`metaToolkitWrites.ts`) refuses every change and tells the user to "run zoma_status for the link". zoma_status said "All set" with no link.
- `getZomaReadiness` now sets `meta.reason: 'meta_reconnect_for_changes'` and a fresh Meta connect link (auth_type=rerequest) when any connected Meta ad account lacks the grant. The checklist adds "[ ] Meta permission to change ads", `next_step` is the reconnect text, and `writes_enabled` is false unless some account has the grant.
- `meta.ready` is unchanged, so the device flow and reads behave as before. Read-only (Databricks) callers never get the step.
