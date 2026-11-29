## ENG-3192: Zoma weekly email shows LinkedIn top campaigns (2026-11-29)

- `backend/src/mcp/zomaWeeklyReport.ts`: LinkedIn now reads adAnalytics with the CAMPAIGN pivot over the report week, resolves names via `listCampaigns`, and fills `topCampaigns` (top 3 by spend; conversions = website conversions + lead form leads). Best-effort like Meta/Google: a failed breakdown leaves the rest of the LinkedIn section intact. Unresolved names show as `Campaign <id>`.
- Still open on ENG-3192: X Ads reader, LinkedIn conversion-event labelling, Google flag hold-back review.
