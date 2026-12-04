## ENG-3237: keep the Meta wrong-Page verdict consistent across sweep and reconnect (2026-12-03)

Two gaps left after agentweb#4321. The twice-daily sweep applied the incomplete-Page-list rule to the
config it read before the Page lookup, so a reconnect landing mid-lookup could be overwritten (verdict
lost, or a cleared one restored); the rule now runs on the fresh read inside the persist callback. A
reconnect whose Page lookup failed carried `has_meta_pages: false` over but dropped
`existing_ads_page_id`; the Page ID is now carried with it.

A reconnect also carries `meta_page_count` with a carried-over Page list, which the Zoma ad CREATE gate
reads. The sweep writes no Page answer when the stored access token is no longer the one its lookup used.

A failed lookup of the Pages an account's existing ads use is now "unverified" (`getExistingAdPageIds`
returns `undefined`), not "no ads" (`[]`). On a complete Page list the sweep and reconnect used to lift
a recorded wrong-Page verdict when that lookup failed; both now keep it unless the recorded Page is
among the readable Page IDs.
