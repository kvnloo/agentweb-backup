## ENG-3673: A Meta read that ends in the rate limit records that reason (2026-12-24)

When Meta rate limits a read, the failed-call row now has `rate_limit` and Meta's HTTP status. Before, a targeting search or a list of Pages or datasets left no reason, and a campaign list left `upstream_rejected`, because the handler caught the limit and returned a failure of its own. The answer to the caller is the same.
