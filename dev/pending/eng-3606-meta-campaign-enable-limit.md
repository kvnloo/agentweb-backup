## ENG-3606: Turning on a Meta campaign checks the spend limit (2026-12-23)

- `META_TOOLKIT_SPEND_CEILING` was checked when a budget was set and when an ad set was turned on, but not when a campaign was turned on. Google, X and LinkedIn already checked theirs.
- `assertCampaignEnableWithinLimit` in `backend/src/mcp/metaToolkitWrites.ts` checks the campaign's daily budget or, without one, each running ad set's daily budget on its own. A lifetime-only budget is still allowed.
