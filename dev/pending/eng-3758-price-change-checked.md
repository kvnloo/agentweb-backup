## ENG-3758: A product price change is checked before it is called confirmed (2026-12-25)

After `meta_update_product` changed a price, the read-back compared every field except the price, because Meta returns it as text. The answer said "confirmed" even when Meta still showed the old price. It is now `MISMATCH` when the price text didn't change and its digits aren't the price that was sent. Not covered: the price of a new product, because we haven't seen Meta's exact format on a real one.
