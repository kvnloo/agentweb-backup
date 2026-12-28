## ENG-3935: LinkedIn analytics rows without their campaign or day (2026-12-28)

- LinkedIn's adAnalytics answers only the fields in `fields`. `pivotValues` (which campaign, ad or member group a row is about) and `dateRange` are such fields, not something every row has.
- Before: Zoma's GET_ANALYTICS with the agent's own `fields`, and Emma's insights tool by default, got rows of numbers that could not be told apart.
- Now `getAdAnalytics` adds `pivotValues` to every request, and `dateRange` when the rows are split by day, month or year, as long as the request stays within LinkedIn's 20 fields.
- Not tested on real LinkedIn: the AgentWeb user checked has no LinkedIn Ads login.
