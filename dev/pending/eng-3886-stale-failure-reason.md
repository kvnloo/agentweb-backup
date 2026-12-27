## ENG-3886: emma_create_landing_page no longer answers with the reason of an earlier attempt (2026-12-27)

- The generate call can return a page another call is already building. If that page failed before, its record still has the old `errorMessage`, and the tool gave that as the reason (since ENG-3884). `errorMessage` now counts only when the generate call says the page is `failed`; otherwise the reason is the build error or the deployment status.
