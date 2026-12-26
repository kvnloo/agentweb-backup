## ENG-3806: the weekly Zoma email counted an expired copy of an ad account as an unread account (2026-12-26)

- One ad account can be saved more than once for a user (an old record, a teammate's shared copy). `getAdsWeeks` in `mcp/zomaWeeklyReport.ts` reads it once, through a copy whose login works.
- A copy with an expired login now counts as "could not be read" only when no copy of that ad account id works, and once per ad account, not per saved row.
