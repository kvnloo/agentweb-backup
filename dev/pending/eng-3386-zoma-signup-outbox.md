## ENG-3386: Zoma sign-up records survive a deploy and a C-suite outage (2026-12-15)

- Each new Zoma sign-up is written to a new table, `AW-AimSignupOutbox` (account id, time, tracking code; 3-day TTL; created at boot like `AW-SmartleadPushRuns`), then sent at once and marked sent only when C-suite accepted it. A recovery job every 10 minutes sends what is still pending. The kit's fixed event id keeps a repeat from counting twice.
- Records older than 23 hours are given up (the kit refuses them) and logged. With no connection key set, records wait, so sign-ups made before the key is added are still sent.
- If the table cannot be written, sign-ups are sent as before and the log says so once. Registration never waits more than 1.5 seconds for it.
- Data-plane note: one new table, additive, no change to existing data. Asked for by Harsha's agent in the ENG-3386 thread (DynamoDB, retries, no duplicates).
