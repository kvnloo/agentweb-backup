## ENG-3247: Healthy capability sweep clears stale Meta connect-time permissions error (2026-12-09)

A successful ad-account read in `metaAdsCapabilitySync` now unsets `meta_oauth_health_error` (only when set against the same token), so Settings stops showing "Reconnect required" after a transient connect-time `/me/permissions` failure.
