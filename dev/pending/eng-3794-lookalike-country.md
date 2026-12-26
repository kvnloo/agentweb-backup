## ENG-3794: Zoma creates lookalike audiences without a country (2026-12-26)

Meta has ignored `country` in `lookalike_spec` since 2026-09-01 and will refuse it on every API version about 90 days after 2026-11-04. `mcp/metaToolkitAudienceSources.ts` no longer takes or sends it, and the preview says that the ad set's locations decide where the audience is shown. A call that still sends `country` is refused by name. Emma's own lookalike path (`metaService.ts`, `emma/impl/adsApis.ts`) still sends it.
