## ENG-3192: X Ads numbers in the Zoma weekly email (2026-12-19)

- `backend/src/mcp/zomaWeeklyReport.ts` now reads X Ads for the weekly email: `xAdsWeek` calls the synchronous stats endpoint (`/stats/accounts/:id`, entity ACCOUNT, granularity DAY, metric groups ENGAGEMENT + BILLING + WEB_CONVERSION) over both weeks, in the 6-day windows `chunkDateRange` already uses for `x_ads_read`. The `not_reported` status and its "connected, not in this email yet" line are gone.
- Conversions on X = purchases + sign-ups + downloads + custom events (`conversion_*.metric`). Site visits are left out. This is a judgment call that no live X account with conversion tracking has confirmed yet.
- Permanence is decided by HTTP status only (`X Ads stats failed: HTTP <n>`): 401/403 show "could not read", anything else is retried on the next hourly tick until the window's last tick. X's own error text is never matched, because it can contain words like "permission" on a 5xx.
- Top three campaigns are best-effort and skipped when the account has more than 40 campaigns (X takes 20 ids per stats call; a ranking from a partial read would be wrong).
- Not proven live: there is no X Ads account with delivery to read in staging. `start_time`/`end_time` are sent as dates, the same shape the shipped `x_ads_read GET_STATS` sends.
