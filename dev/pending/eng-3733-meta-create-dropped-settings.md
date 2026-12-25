## ENG-3733: the preview for a new Meta ad set showed settings that were never sent (2026-12-25)

- `metaService.createAdSet` and `createAd` copy a fixed list of settings. `spend_cap` and `frequency_control_specs` on an ad set were previewed, approved and then dropped. `CREATE_FIELDS` in `metaToolkitWrites.ts` now refuses anything else before the preview; a test compares the list with what `createAdSet` hands to Meta, so add a new setting in both.
- `createMetaAdsAdSet` removes an ad set's own budget when its campaign has one. The Zoma guard reads the campaign first and refuses instead. If that read fails, the preview still shows the budget.
