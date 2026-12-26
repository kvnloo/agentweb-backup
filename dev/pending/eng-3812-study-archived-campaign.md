## ENG-3812: A/B test and lift study creates refuse deleted and archived campaigns (2026-12-26)

- `ads_experiment_abtest_create_test` and `ads_experiment_lift_create_test` now refuse a deleted or archived campaign before the preview and again on the confirm, as `ads_experiment_check_eligibility` already said it can't run. Before, they previewed it like any other.
