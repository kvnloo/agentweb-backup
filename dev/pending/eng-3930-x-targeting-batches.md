## ENG-3930: an X line item gets all of its targeting when there are more than 500 values (2026-12-28)

X refuses a targeting batch of more than 500 values, and Zoma sent all of them in one request (up to 2,200), so the new line item stayed without targeting. `executeXAdsWrite` in `mcp/xAdsToolkitWrites.ts` now sends batches of 500 and stops at the first one that fails. The check afterwards reads up to 5,000 values instead of 1,000. When a later batch is refused, `targeting_error` is X's own reason and `missing_targeting` lists what is not set.
