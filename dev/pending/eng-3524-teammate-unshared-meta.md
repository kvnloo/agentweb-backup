## ENG-3524: Zoma ads tools stop sending people to an admin over a teammate's unshared Meta ad account (2026-12-22)

- When no Meta login works and the only ad account in view is a teammate's that was never shared in Meta, a Meta ads tool called without `account_id` now says to connect Meta, as `zoma_status` already does. It used to say only that an admin must grant access.
- `resolveProviderAccount` (`backend/src/mcp/zomaProviders.ts`) takes the caller's `userId` and leaves teammates' accounts out of the reason it gives. This holds for every ad platform. A teammate's working account is still used.
- Also fixes the `npm run typecheck` error on main in `eng3293.agentSuiteSlackProvision.test.ts` (missing `orgId`, since #4687).
