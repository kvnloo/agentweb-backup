## ENG-3807: a cancelled Meta A/B test no longer blocks its campaigns (2026-12-26)

- The in-use check for A/B tests and lift studies skips a study with a `canceled_time`. Before, only a past `end_time` ended a study, and Meta keeps the cancellation in its own field.
- `ads_experiment_list_tests` and the two get tools now return `canceled_time`, so an agent can tell a cancelled test from a running one.
