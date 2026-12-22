## ENG-3529: Zoma says which Meta ad account an answer is about when it chose one (2026-12-22)

- With several usable Meta ad accounts and no `account_id`, Zoma runs on the biggest spender of the last 30 days (ENG-3127) but the answer never said so. The result now carries `ad_account_used`: `account_id`, `name`, `chosen_by: "highest_spend_last_30_days"` and `other_accounts` (ids and names).
- It is added in one place, at the end of `runAuthenticatedMetaToolkitCall` (`backend/src/mcp/metaToolkitGateway.ts`), so every Meta tool that runs on an ad account has it. It is left out when the caller passed `account_id` or only one account is usable.
- Google, YouTube, X and LinkedIn refuse when several accounts match, so they do not need it.
