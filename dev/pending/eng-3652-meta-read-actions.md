## ENG-3652: meta_ads_read refuses an action the entity_type doesn't have (2026-12-24)

Over plain HTTPS, `meta_ads_read` with an action its `entity_type` doesn't have, such as SEARCH on CAMPAIGN, is now a 400 that names the actions it has. It was a 500 that said not to retry; on CUSTOM_AUDIENCE and DATASET it was a 200 with `success: false`. Nothing is sent to Meta and nothing is billed. PAGE and TARGETING ignore the action, so they still take any read action.
