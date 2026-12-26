## ENG-3803: zoma_usage tells the truth about the plan (2026-12-26)

- When Stripe can't be read, `zoma_usage` says that the plan could not be checked (`check_failed: true`), as `zoma_status` does. Before, a paying customer read "not started".
- Without a running plan, and during the trial, there is no overage line and `overage_cents` is 0. Stripe doesn't bill usage recorded during a trial.
- Stripe keeps the last billing period on a cancelled subscription. `usagePeriod` uses a subscription's period only while the plan runs, otherwise the UTC month.
