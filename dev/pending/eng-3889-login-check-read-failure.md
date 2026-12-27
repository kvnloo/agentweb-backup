## ENG-3889: a login that can't be checked is a 503, not a dead login (2026-12-27)

- The portal ends the session on any `401` with `code: "session_invalid"`. `authenticateToken` gave that for a failed database read too, so one failed read logged people out.
- `authenticateToken` now answers `503` when the accounts can't be read. A refused login is still `401 session_invalid`.
- `getUserFromToken` is unchanged. Its other callers only ask whether somebody is signed in, and "no" is the safe answer there.
- Sandbox (`eval_*`) logins keep `401` in an outage: `evaluationHttpBoundary` runs first, and `evaluationAccess.test.ts` pins that.
- On a page load the portal drops the login after any error of `/api/auth/me` (ENG-3890).
