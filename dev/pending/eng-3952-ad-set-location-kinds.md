## ENG-3952: a new Meta ad set can use a radius, media market, place or country group as its only location (2026-12-28)

`createMetaAdsAdSet` refused these, although the ad set update already took most of them. Both now use `META_AD_SET_LOCATION_KINDS` in `services/agentMode/metaAdSetCreateRules.ts`. Add a kind there only after Meta has accepted it alone (`~/.agentweb-swarm/evidence/adSetLocationKinds.ts` asks with `validate_only`).
