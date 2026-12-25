## ENG-3674: A Meta change preview that ends in the rate limit is not billed (2026-12-24)

When Meta rate limited a read that Zoma makes before a preview, the caller got the rate limit answer and no preview, but the call was billed and counted. Now it is not, and it leaves one failed-call row with `rate_limit` and Meta's HTTP status. The same goes for a boost preview and a report. A change that Meta accepted is still billed when only the check afterwards is rate limited. A confirmed archive or delete that stops at the ownership read before the change is not billed either: nothing was sent.
