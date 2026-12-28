## ENG-3937: a Meta targeting search keeps to the type that was asked for (2026-12-28)

- `searchTargeting` (`services/metaService.ts`, used by Zoma's `meta_ads_read` TARGETING SEARCH and Emma's Meta tool) sent `type` and `class`. Meta's `targetingsearch` ignores both, so interests, behaviors and demographics all got the same mixed list. It reads `limit_type`.
- Now `adinterest` sends `limit_type=interests` and `adbehavior` sends `limit_type=behaviors`. Meta has no value for demographics as a whole, so for `addemographics` the interests and behaviors are taken out of its answer.
- For behaviors and demographics Meta still fills the list up with unrelated large groups after the matches.
- Checked on our own ad account.
