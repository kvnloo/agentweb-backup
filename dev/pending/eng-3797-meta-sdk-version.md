## ENG-3797: calls through Meta's library follow META_API_VERSION (2026-12-26)

`facebook-nodejs-business-sdk` 24.0.1 has Graph `v24.0` built in, whose Marketing API ended on 2026-11-10. In production Meta still answered with `facebook-api-version: v24.0` and "You are calling a deprecated version of the Ads API" (2026-12-25). `metaService.initApi` now makes the library use `META_API_VERSION` (default `v25.0`), like every other Meta call, so one setting moves all of them.
