## ENG-3501: Zoma connection and launch tests now run on the live code (2026-12-21)

Four modules in `backend/src/mcp/` were imported only by tests: `zomaPlatformConnectionPreflight`,
`zomaOnboardingPrerequisites`, `zomaLaunchStatus` and `zomaFreshAccountRunHarness`. They are deleted.
The connection check Zoma users hit is `assertZomaWriteReady` plus `getZomaReadiness` in
`zomaOnboarding.ts`; Meta's `ads_management` check is `assertAdsManagementGranted` in
`metaToolkitWrites.ts`.

Where each case is proven now:

- Meta and Google connection cases: `eng3320.zomaOnboardingPreflightContract`.
- X connection cases, and three fresh accounts in a row: `eng3501.zomaLiveConnectionGate`.
- Meta without `ads_management`: `eng2303.metaToolkitWrites`.
- Google consent without the Ads permission: `googleAdsAuth` (refused before any row is saved).
- Partial or rejected launches: `eng3304.*LaunchFailureContract` and `eng3331.zomaFirstAdLaunch`.

A rejected launch step now also returns `failed_step` (for example `CREATE AD_SET`): `meta_ads_write`,
Meta creatives, image and video uploads, a boosted Instagram post and Google writes. The message text is
unchanged.

`zomaReadinessBaseline.ts` still has no production caller. It is a report formatter, not a
connection or launch check, so it was left alone.
