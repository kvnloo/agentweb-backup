## ENG-3367: Zoma catalog checks no longer call an unreadable Meta answer healthy (2026-12-22)

`meta_get_catalog_diagnostics` and `meta_get_dynamic_ads_health` treated a Meta answer with no list in it as an empty list, so the agent was told the catalog had no problems. Both now give the error they already give when a read fails. A real empty list is unchanged.

The other catalog list tools still return an empty list in that case; `eng3364` pins that for product feeds.
