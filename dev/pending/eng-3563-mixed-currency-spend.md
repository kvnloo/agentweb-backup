## ENG-3563: Zoma asks which Meta ad account to use when their spend is in different currencies (2026-12-23)

- With several Meta ad accounts and no `account_id`, Zoma runs on the biggest spender. It compared plain numbers, so 30,000 JPY beat 5,000 USD.
- It now also reads `account_currency`. If the accounts that spent money use different currencies, it asks for `account_id` with the existing message. Accounts that spent nothing don't count.
- Code: `pickActiveMetaAccount` in `backend/src/mcp/metaToolkitGateway.ts`.
