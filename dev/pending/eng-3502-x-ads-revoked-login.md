## ENG-3502: a revoked X Ads login now asks for a reconnect (2026-12-21)

`needs_reconnect` on an `x_ads` row was read by `xAdsConnectionIsUsable` but nothing ever set it, so
a 401 from X surfaced as "internal error (XAdsApiError) before Meta answered".

`xAdsToolkitGateway.ts` now handles a 401: `confirmXLoginRevoked` (`xAdsClient.ts`) lists the
login's ad accounts and checks that X still accepts our app keys. Only when the login alone is refused does it
set `needs_reconnect`, on every row of that owner holding the same token. If our app keys are what
X refuses, no customer is marked.

Other 4xx answers from X reach the caller as X's own text. 5xx and no-response errors are unchanged.
