## ENG-3322: Per-work-type Slack comfort survey schema & aggregation (2026-12-10)

Added `backend/src/observability/slackComfortSurvey.ts`: fail-closed validator for pilot Slack-comfort responses (strategy, asset_creation_review, reporting, debugging; integer 1-5) and a non-mutating per-account/overall per-work-type aggregator. Pure, jest-covered, not yet wired.
