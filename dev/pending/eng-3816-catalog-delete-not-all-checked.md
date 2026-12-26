## ENG-3816: the catalog delete preview says when not everything was checked (2026-12-26)

- `meta_catalog_delete` named the active campaigns and ad sets it found as if they were all of them, also when it had read only the first 500 of each or the first 100 product sets. The refusal and the preview now say that more can use the catalog, the number of product sets reads "at least 100", and a preview made after a full check no longer confirms a delete made without one.
- The refusal of `meta_product_set_delete` says the same about ad sets; its preview already did.
