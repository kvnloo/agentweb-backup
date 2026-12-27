## ENG-3905: a LinkedIn audience estimate without a list is a failed read (2026-12-27)

`linkedin_ads_read` `ESTIMATE_AUDIENCE` goes through `listStep` like the other list reads (ENG-3552), so an answer without `elements` is an error instead of `success: true`.
