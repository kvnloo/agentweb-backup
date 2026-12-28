## ENG-3952: a new Meta ad set can use a radius, media market or other kind of place as its only location (2026-12-28)

`createMetaAdsAdSet` refused these, although the ad set update already took most of them. Both now use `META_AD_SET_LOCATION_KINDS` in `services/agentMode/metaAdSetCreateRules.ts`. Add a kind there only after Meta has accepted it alone (`~/.agentweb-swarm/evidence/adSetLocationKinds.ts` asks with `validate_only`). On 2026-12-28 it accepted every kind on the list except `places`, for which its search returned nothing to test with.
