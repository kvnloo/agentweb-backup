## ENG-3736: Zoma catalog, Page and learning phase reads refuse an argument they don't take (2026-12-25)

`meta_learning_phase` with `campaign_ids`, or `meta_list_products` with `product_set_id`, ignored the argument and answered for the whole account or catalog. The catalog, Page, Instagram, Ad Library, account health and learning phase reads now refuse it by name before an ad account is looked up. The check is `assertMetaAccountReadArgs` in `metaToolkitReadArgs.ts`; empty values and `limit` still pass.
