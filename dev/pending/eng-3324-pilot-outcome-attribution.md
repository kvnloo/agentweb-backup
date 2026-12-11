## ENG-3324: Pilot human-intervention vs harness-outcome attribution splitter (2026-12-10)

Added `backend/src/observability/pilotOutcomeAttribution.ts`: pure splitter partitioning pilot request records into autonomous_verified / human_assisted_verified / unverified_or_failed with per-bucket counts, rates and median durations; malformed records go to `invalidRecords` and are excluded from all denominators. Jest-covered, not yet wired.
