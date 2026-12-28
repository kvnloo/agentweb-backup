## ENG-3939: Google target CPA and target ROAS on Search and Performance Max (2026-12-28)

- Google refuses the standard `target_cpa` and `target_roas` schemes on Search and Performance Max campaigns (`OPERATION_NOT_PERMITTED_FOR_CONTEXT`), so `TARGET_CPA` and `TARGET_ROAS` could never create one, for Zoma or Emma.
- `sentBiddingStrategy` in `services/googleAdsBidTargets.ts` now sends the same target as `maximize_conversions.target_cpa_micros` or `maximize_conversion_value.target_roas` there. Google then lists the campaign as `MAXIMIZE_CONVERSIONS` or `MAXIMIZE_CONVERSION_VALUE`. Display is unchanged.
- An update does not say which type the campaign is, so `updateCampaign` reads it first, only for these two strategies.
- Checked against real Google with `validateOnly`: refused before, accepted now. No campaign was created.
- Opslane can now see Google Ads requests: `.opslane/aws-local.cjs` answers the read of our Google Ads secret with placeholder values. Without it the app stopped before it sent or logged anything (run 3851).
