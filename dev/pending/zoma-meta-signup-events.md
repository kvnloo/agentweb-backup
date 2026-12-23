## ZOMA sign-ups from our own ads are reported to Meta, off by default (2026-12-23)

- `services/zomaAdEvents.ts` + `zomaAdEventStore.ts` (new table `AW-ZomaAdEvents`, 30-day TTL): a measurable zomamcp.com visit is stored by `POST /api/zoma/attribution`; a new ZOMA account from that visit queues one `CompleteRegistration`, and the paid trial fee one `StartTrial`. Sent every minute with retries.
- The visitor ID (`?vid=` on the MCP URL) travels like the tracking code and ends inside the signed sign-up intent, so the customer portal needs no change to carry it.
- Off unless `ZOMA_META_EVENTS_ENABLED=true`. Also needs `ZOMA_META_DATASET_ID` and `ZOMA_META_CAPI_TOKEN`. Staging only: `ZOMA_META_TEST_EVENT_CODE`. Rollback: set the switch to anything else.
- The older server-side `CompleteRegistration` in `controllers/auth.ts` no longer fires for ZOMA sign-ups.
- Opt-out by email: `src/scripts/zoma-forget-ad-visit.ts`.
