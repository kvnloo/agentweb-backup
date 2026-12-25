## ENG-3736: Zoma catalog, Page and learning phase reads refuse an argument they don't take (2026-12-25)

`meta_learning_phase` with `campaign_ids`, or `meta_list_products` with `product_set_id`, ignored the argument and answered for the whole account or catalog. The catalog, Page, Instagram, Ad Library, account health and learning phase reads now refuse it by name before an ad account is looked up. The check is `assertMetaAccountReadArgs` in `metaToolkitReadArgs.ts`; empty values and `limit` still pass.

Over plain HTTPS, such an argument sent beside `args` was dropped by the route before any tool could check it. `argumentsBesideArgs` in `routes/metaToolkit.ts` now passes it on when some Zoma tool takes an argument of that name, or when the body has no `args` at all. A client's own fields beside `args` (`client_id`, `request_id`) and the tool's name still stay out. This applies to every tool on that route.
