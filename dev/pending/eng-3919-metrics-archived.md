## ENG-3919: get_meta_ads_metrics counts archived campaigns, and its top 10 is sorted by spend (2026-12-27)

Meta leaves archived objects out of its lists, and also out of an insights read that has a filter, unless the filter names their status. So their spend was missing from the totals. The insights reads now ask for every status, and an object that is only in the insights joins the list with the name its row gives. The two "Top 10 by Spend" tables took the first ten rows in Meta's order; they are now sorted.
