## ENG-3558: Zoma's catalog reads no longer say "empty" when Meta's answer can't be read (2026-12-22)

- An answer from Meta without a list was read as an empty list by `meta_list_products`, `meta_list_product_sets`, `meta_list_product_feeds`, `meta_get_catalog_data_sources`, `meta_list_dpa_eligible_catalogs` and `meta_get_suggested_filter`. They now give their existing "Could not read catalogs from Meta" or "Meta could not evaluate this filter" error. A real empty list still means none.
