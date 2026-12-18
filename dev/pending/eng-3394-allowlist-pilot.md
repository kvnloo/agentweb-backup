## ENG-3394: pilot owners allowlisted for portal auto-continue, still off until an org flag is set (2026-12-15)

`TIMEOUT_RESUME_OWNER_ALLOWLIST` (`backend/src/services/agentMode/timeoutResume.ts`) now lists three session owners: the designated production test account, and the two xCures owners (together they own all 14 historical time-limit stops). The list is pinned by `timeoutResumeAllowlist.test.ts`, so any change to it needs a reviewed edit there too.

- **Listing does not turn the feature on.** An owner's org must also carry `portalTimeoutResumeEnabled = true` in AW-Organizations. No org carries it yet, so every turn still behaves as before. For a listed owner the only difference is a few small reads on that owner's own turns (the session's chain record, the user, the org).
- **The recovery sweep now runs** (one AdminUpdatedAtIndex query per server every 2 minutes, at most 20 pages). With no active chain it finds nothing; measured 0.5 capacity units on an empty window.
- **Order of enabling:** test org first (`cb165842-ef71-4cf8-ba29-5edc25daeaac`, one user), one watched real long read-only request, then the xCures org (`3583d005-434b-449f-901d-1b250452d19d`). Each is a single attribute write on that org item and needs the owner's explicit go; the xCures write changes a real customer account.
- **Rollback:** set the org field back to false (takes effect at the next round) or remove the ids and deploy. Stored run records are inert.
- No new table, index or attribute: the org field and the `timeoutResume` session attribute were approved with #4516 (2026-12-15).
