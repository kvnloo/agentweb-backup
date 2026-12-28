## ENG-3925: the YouTube report totals cover every row (2026-12-28)

`youtube_ads_read` REPORT asked Google for at most 200 rows and added up only those, so `totals` was too low for an account with more. The query has no limit now: the totals use every row, and the answer lists the 200 biggest spenders with `truncated: true` when more exist.
