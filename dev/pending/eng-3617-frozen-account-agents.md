## ENG-3617: Freezing an account stops its agents (2026-12-23)

- `backend/src/services/frozenAccount.ts`: `isAccountFrozen` reads `isActive`. OAuth access and refresh tokens, `aw_` keys and `zoma_` tokens check it on every use, so a frozen account's agents are refused from the next call. Before, only the portal login checked it.
- Nothing is revoked or used up, so the same sign-in works again after an unfreeze if it hasn't expired.
- If the account can't be read, Zoma answers 503 "try again shortly" and never signs the agent out. This now also covers a key or token that can't be read.
- One more read of the users table per agent request.
