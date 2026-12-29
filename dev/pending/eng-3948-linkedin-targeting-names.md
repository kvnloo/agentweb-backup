## ENG-3948: the preview of a new LinkedIn campaign names its places and job titles (2026-12-28)

The preview listed only URNs, for example `urn:li:geo:102095887`. `targetingNames` in `mcp/linkedInAdsToolkitWrites.ts` now asks LinkedIn for the names in one read (`adTargetingEntities?q=urns`). The names are not part of the preview token, and when the read fails, or a campaign has more than 100 targeting values, the preview shows the URNs as before. The answer's shape is from LinkedIn's reference: we have no LinkedIn Ads login of our own to try it with.
