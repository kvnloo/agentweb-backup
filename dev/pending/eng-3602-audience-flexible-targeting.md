## ENG-3602: Deleting a Meta audience sees ad sets that use it through flexible targeting (2026-12-23)

- Meta keeps an ad set's audiences in four places: `custom_audiences`, `excluded_custom_audiences`, `flexible_spec[]` and `exclusions`. Zoma's audience tool read only the first two, so it could say "No ad sets in this account use it." about an audience that an active ad set targets.
- `DELETE`, `LIST_AD_SETS` and `EXCLUDE_CUSTOMERS` now read all four. Use `targetedAudienceIds` and `excludedAudienceIds` in `backend/src/mcp/metaToolkitAudiences.ts` for a new check of this kind.
