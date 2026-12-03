## ENG-3237: keep the Meta wrong-Page verdict consistent across sweep and reconnect (2026-12-03)

Two gaps left after agentweb#4321. The twice-daily sweep applied the incomplete-Page-list rule to the
config it read before the Page lookup, so a reconnect landing mid-lookup could be overwritten (verdict
lost, or a cleared one restored); the rule now runs on the fresh read inside the persist callback. A
reconnect whose Page lookup failed carried `has_meta_pages: false` over but dropped
`existing_ads_page_id`; the Page ID is now carried with it.
