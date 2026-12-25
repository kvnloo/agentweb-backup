## ENG-3650: Two Zoma read failures answer 400 instead of 500 (2026-12-24)

Over plain HTTPS, an A/B test or lift study read that Meta never answers is now refused like the catalog reads: 400 with a next step. `meta_ads_read` with an unknown `entity_type` is a 400 that names the accepted values. Both were a 500 that said not to retry. Failed-call rows and billing are unchanged. An `entity_type` that cannot be read as text, such as `{"toString":1}`, is a 400 on every tool. The type check now runs before the ad account is picked, so a caller with several accounts sees it first.
