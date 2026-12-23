## ENG-3605: Turning on an X campaign is refused when a running line item has no daily budget (2026-12-23)

- An X line item can have only a total budget. X then spreads it over the flight, so its daily spend is unknown. Zoma counted it as 0 when a campaign was turned on, so the spend limit passed and the preview could say "up to 0.00 USD/day".
- `CAMPAIGN ACTIVATE` in `backend/src/mcp/xAdsToolkitWrites.ts` now leaves the unlocked spend undefined in that case, and `evaluateMetaSpendCeiling` refuses an undefined amount. In a spend check, never turn a missing budget into 0.
