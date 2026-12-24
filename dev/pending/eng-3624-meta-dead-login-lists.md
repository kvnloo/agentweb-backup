## ENG-3624: a revoked Meta login shows as disconnected in every account list (2026-12-23)

`meta` is now in `DEAD_LOGIN_MESSAGE` (`utils/deadLoginStatus.ts`), so a Meta connection marked `needs_reconnect` (ENG-3623) reads "Disconnected — please reconnect" in Settings and in the org's shared accounts, and `isTokenValid` is false for it. The org list keeps `ads_capable` on such a row: the portal shows an org-only Meta row as active when that field is missing.
