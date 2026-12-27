## ENG-3884: emma_create_landing_page gives the real reason a page failed (2026-12-27)

- The reason is now the generation's `errorMessage`, else the build error, else the deployment status. Launch readiness (for example missing tracking) is no longer given as the reason, and the error is never empty.
- `emma_edit_landing_page` marks its two answers for a publish right withdrawn during the call with `isError`.
