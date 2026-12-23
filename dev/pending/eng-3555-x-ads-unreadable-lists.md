## ENG-3555: X Ads reads no longer say "nothing there" when X's answer can't be read (2026-12-22)

When X answers with success but without a list, `x_ads_read`, the checks around an X Ads write and connecting X Ads
now treat it as a failed read. Before, it counted as an empty list: activating a campaign could say it had no line
items and skip the spend limit, and `GET_STATS` could leave out part of the date range. A real empty list still means "none".
