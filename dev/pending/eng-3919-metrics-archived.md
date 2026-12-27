## ENG-3919: get_meta_ads_metrics counts archived campaigns, and its top 10 is sorted by spend (2026-12-27)

Meta's lists of campaigns, ad sets and ads leave out archived objects, and an insights row without a listed object was dropped, so their spend was missing from the totals. Such an object now joins the list with the name its insights row gives. The two "Top 10 by Spend" tables took the first ten rows in Meta's order; they are now sorted.
