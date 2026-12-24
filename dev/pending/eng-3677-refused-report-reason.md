## ENG-3677: A refused report or custom audience list records why Meta refused it (2026-12-24)

When Meta refused `call_meta_ads_insights_api` or a custom audience list, the failed-call row had no reason, and a report with a bad field also had no HTTP status. The row now has the reason a campaign list leaves for the same answer. It travels on a symbol key (`META_READ_REFUSAL`), so the answer to the caller doesn't change.
