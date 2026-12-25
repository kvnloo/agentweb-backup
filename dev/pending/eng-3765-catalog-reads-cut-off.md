## ENG-3765: catalog health and diagnostics no longer stop at the first page without saying so (2026-12-25)

- `meta_get_dynamic_ads_health` and `meta_get_catalog_data_sources` read every page of a catalog's product sets, feeds, event sources and issues (`readAllPages`). They read only the first 100 of each before, and reported 100 as the total.
- `meta_get_catalog_diagnostics` still returns 25 issues, or `limit`, and now sets `truncated` with a note when Meta has more, like the other catalog lists.
