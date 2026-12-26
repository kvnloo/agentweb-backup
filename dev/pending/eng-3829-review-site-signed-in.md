## ENG-3829: emma_review_site counts a signed-in caller by user (2026-12-26)

- The tool put everyone under the limits for callers without an account (5 an hour per address, 200 a day in total), so a signed-in user was refused after five reviews and told to connect an account.
- A signed-in caller now goes through `CallGuard`, like the other Emma MCP tools: 60 reviews an hour per user, 5 at a time per user, 20 at a time per process. The counts are per server process. The texts are the guard's existing ones.
- Callers without an account keep the limits and texts of ENG-1034.
- `CallGuard` moved from `contentTools.ts` to `callGuard.ts` (no imports) and takes an optional number of parallel calls per caller; the other tools stay at one.
