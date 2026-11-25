## ENG-3184: Zoma Google Ads guarded campaign removal (2026-11-25)

- Zoma's Google Ads toolkit now accepts `CAMPAIGN REMOVE (campaign_resource_name)` through the same guarded flow as `KEYWORD REMOVE`: preview + single-use token bound to the campaign's current state, dispatched once through Emma's handler, then read back.
- Missing or already-REMOVED campaigns are refused before a token is minted. Read-back REMOVED (or definitively not found) = CONFIRMED; still ENABLED/PAUSED = MISMATCH; read failure = UNCONFIRMED. The preview states removal is permanent (Google cannot re-enable a removed campaign; history stays in reporting).
- Tests that used `CAMPAIGN REMOVE` as the example of a refused op now use `BUDGET REMOVE` / `AD_GROUP REMOVE`, which stay refused.
