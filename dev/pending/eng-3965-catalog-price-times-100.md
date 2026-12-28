## ENG-3965: A product price is multiplied by 100 in every currency (2026-12-28)

Meta takes the price of a catalog product multiplied by 100 in every currency, also in those without cents. `meta_product_create` and `meta_update_product` asked for "minor units", so an agent sent `490` for ¥490 and Meta got ¥4.90, while the preview showed ¥490.00 because it used the ad budget rules. The preview now divides by 100 in every currency, and the tool descriptions and both agent guides say so with a yen example. What is sent to Meta for a given number has not changed.
