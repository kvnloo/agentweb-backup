## ENG-3585: Opslane ignores new `env` entries in opslane.yml (2026-12-23)

`opslane.yml` has set `AGENT_RUNTIME_SPINE_ENABLED: "true"` since #4217, but Opslane's later reports on #4283
and #4352 say it is unset, and #4744 failed because no agent run records were written. Opslane seems to run from
a saved copy of the `env` section. It does build `test-env/Dockerfile.backend`, so the setting is now an `ENV`
default there too. Whether that reaches Opslane's app is unproven until a new run reads agent run records.
