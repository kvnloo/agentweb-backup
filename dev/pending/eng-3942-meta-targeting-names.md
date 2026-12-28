## ENG-3942: the preview of a Meta ad set names its cities and interests (2026-12-28)

The preview showed a city as `{"key":"2478130"}`, and an interest with the name the agent sent, although Meta targets by the id. `mcp/metaTargetingNames.ts` reads Meta's names from `search?type=adgeolocationmeta` and `act_<id>/targetingvalidation`. These reads use their own HTTP client: with the toolkit's shared one, a rate limit on them would fail the whole preview. The names are not part of the preview token. Language ids (`locales`) and custom audience ids still have no names.
