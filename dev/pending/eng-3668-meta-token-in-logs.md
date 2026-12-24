## ENG-3668: Meta access tokens stay out of the backend log (2026-12-24)

When Meta refused a call, some log lines printed the whole error. An SDK error holds its request URL and an axios error its request settings, and both have the access token in them. The Meta log lines in `agentModeService.ts`, `emma/impl/adsApis.ts` and `metaService.ts` now go through `metaErrorForLog`, which cuts the token out and keeps the rest of the error. Use it for any new line that logs a Meta error.
