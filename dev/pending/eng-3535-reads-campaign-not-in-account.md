## ENG-3535: three more Zoma reads say when a campaign is not in the ad account (2026-12-22)

- `call_google_ads_reporting_api` (dashboard), `meta_learning_phase` and `call_meta_ads_insights_api` now name a requested campaign of another ad account (`campaign_ids_not_in_account`, and a sentence in `message`), as ENG-3531 and ENG-3532 did for the two reports.
- Meta insights on a campaign id returned the other account's real spend under this account's id. The numbers are still returned, with the campaign named.
- The checks run in the Zoma gateways, because the handlers are shared with Emma. A Meta or Google check costs one extra read, and is skipped when the answer already proves the campaign is in the account.
