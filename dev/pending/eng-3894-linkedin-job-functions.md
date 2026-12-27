## ENG-3894: LinkedIn's job function facet is `jobFunctions` (2026-12-27)

LinkedIn refuses `urn:li:adTargetingFacet:functions` ("Failed to fully deserialize expression"). The name is `jobFunctions`, and it can only be listed (`q=adTargetingFacet`), not searched by text. `services/linkedInTargetingFacets.ts` holds the wrong names we correct (`functions`, `jobTitles`); it applies to targeting searches, audience estimates and new campaigns, for Emma and Zoma. A raw `targeting_criteria` on a campaign update is still sent as given.
