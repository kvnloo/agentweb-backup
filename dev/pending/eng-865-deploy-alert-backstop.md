## ENG-865: a failed deploy alerts even when GitHub loses the run (2026-12-23)

- On 2026-11-29 GitHub had an internal error during a production deploy (run 46217555022). It closed the run as failed and never created the alert job, so nobody was told.
- `deploy-alert-backstop.yml` now runs after every failed Deploy run and sends the same Slack alert if the run did not send one. Deploys that alert by themselves still send one message.
