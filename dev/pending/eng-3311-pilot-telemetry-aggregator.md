## ENG-3311: Pilot outcome & human-intervention telemetry aggregator (2026-12-10)

Pure `backend/src/observability/pilotTelemetry.ts` folds Emma→Hermes pilot events into per-client/per-workType completion, intervention and median/p90 time-to-complete metrics, flagging malformed events. Not wired to runtime yet; no DB or copy change.
