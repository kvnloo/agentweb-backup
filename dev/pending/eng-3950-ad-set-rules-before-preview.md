## ENG-3950: the rules for a new Meta ad set run before Zoma's preview (2026-12-28)

Zoma previewed ad sets that `createMetaAdsAdSet` then refused after the approval (no budget, wrong goal, no end time and so on). The rules now live in `services/agentMode/metaAdSetCreateRules.ts`; the create and the preview both call them. Add a new rule there, not in the service. The function fills in defaults, so a caller that only checks passes a copy. `readBackMetaNode` now returns a campaign's `objective`, which the goal rule needs.
