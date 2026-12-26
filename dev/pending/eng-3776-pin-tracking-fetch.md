## ENG-3776: the landing page check connects to the address it checked (2026-12-26)

- `fetchHtmlFollowingRedirects` (`googleAdsTrackingPreflight.ts`) passes the checked address of each hop to `get`, and the
  Google and Meta checks connect to it. Before, the request looked the address up again and could get another one.
- `pinnedLookup` in `utils/ssrfGuard.ts` is the axios `lookup` for that; the three copies of it there use it too.
- `emma/impl/htmlTools.ts`, `services/pdfRenderService.ts` and `routes/crm.ts` still use `assertPublicHostname`.
