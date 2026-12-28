## ENG-3793: the last two fixed Meta API versions follow META_API_VERSION (2026-12-26)

Zoma's spend read that picks the ad account (the Marketing API's `insights` of an ad account) used v21.0. That Marketing API version already ended on 2025-09-09, and the read only works because Meta upgrades old calls where it can; Graph API v21.0 itself ends on 2027-01-21. The paid ads dashboard had v25.0 written in. Both now use `META_API_VERSION` (default v25.0), like the other Meta calls. Marketing API v25.0 itself ends on 2027-02-23.
