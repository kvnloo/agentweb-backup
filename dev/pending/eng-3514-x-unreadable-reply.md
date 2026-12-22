## ENG-3514: an X Ads reply that cannot be read is unconfirmed, not rejected (2026-12-22)

`x_ads_write` said "X rejected the change, so nothing was changed" when X answered 200 with a body that was not
JSON or was cut off, so a retry could create a duplicate. Only a definite 4xx (other than 408) now counts as a
rejection. Anything else is `UNCONFIRMED`. New line item targeting with an unclear answer is settled by reading it back.
