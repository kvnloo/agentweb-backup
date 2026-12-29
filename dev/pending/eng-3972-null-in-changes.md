## ENG-3972: null for an unused setting no longer gets a Google, YouTube, X or LinkedIn change refused (2026-12-29)

- The four gateways drop a top-level `null` for a setting the tool has before a change is checked (`withoutNullSettings` in `zomaWriteGuard.ts`). The preview, the token and the request are the same as without that setting.
- Still handled as before: a `null` for a name the tool doesn't have, `end_time: null` in a LinkedIn edit (it can mean "remove the end date"), a `null` inside a setting such as X's `targeting`, and all reads.
