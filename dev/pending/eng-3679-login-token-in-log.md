## ENG-3679: A Meta or Instagram login no longer logs the access token when a later call fails (2026-12-24)

When the login works and the next call to Meta fails, the log lines in `metaOAuthFinalize.ts` and `InstagramService.handleError` keep the reason and cut the access token out. The error that `InstagramService` throws has it cut out too, and `redactMetaToken` now also knows Instagram tokens. The answer of `/finalize` is the same.
