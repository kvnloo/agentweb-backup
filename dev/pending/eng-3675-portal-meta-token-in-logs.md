## ENG-3675: The portal's Meta routes keep tokens and the app secret out of the log (2026-12-24)

`routes/metaV2.ts`, `routes/meta.ts` and `routes/metaAuth.ts` printed Meta's errors and answers whole. Those can hold the access token: in the request URL of an SDK error, in a "Malformed access token" message, and in the `paging.next` URL of a page list that worked. A refused login (`/finalize`) printed our Meta app secret too, because an axios error holds its request settings. These lines now go through `metaErrorForLog`, which also cuts out `client_secret` and `fb_exchange_token`.
