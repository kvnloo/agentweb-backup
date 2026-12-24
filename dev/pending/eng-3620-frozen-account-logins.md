## ENG-3620: Freezing an account ends its open logins (2026-12-23)

- `getUserFromToken` (`backend/src/middleware/auth.ts`) and the socket handshake (`backend/src/server.ts`) refuse a login whose account has `isActive: false`. Before, only a new login was refused and an open one lasted up to 90 days.
- Google sign-in (`googleCallback`) never checked `isActive`, so a frozen account could log in that way. It now gets the same `account_deactivated` answer as a password login.
- The freeze route also drops the account's open sockets, with the function a password change uses.
- Support can still open a frozen account through delegated access. A frozen contractor can't use theirs.
- The same login works again after an unfreeze.
