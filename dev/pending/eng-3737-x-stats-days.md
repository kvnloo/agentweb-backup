## ENG-3737: X Ads stats by day have one entry per day (2026-12-25)

`x_ads_read` GET_STATS asks X for 6 days at a time. X answers `null` for a part without delivery, and `mergeStatsWindows` added one empty entry for it, so the numbers of later days landed on earlier dates. It now gets the number of days in each part and fills every missing day with `null`. `granularity: TOTAL` is unchanged.
