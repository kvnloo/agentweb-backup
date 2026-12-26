## ENG-3780: a wrong expiresAt no longer creates an unusable or endless API key (2026-12-26)

- `POST /api/v1/agent/api-keys` stored any `expiresAt`. Text that isn't a date, a number or a past date gave a key that
  answered 401 from the first call; `0` and `""` gave a key without an expiry. Now 400, as on the admin route.
- Both routes use `checkExpiresAt` (`routes/agentApi.ts`). Leaving it out, or `null`, still means no expiry.
