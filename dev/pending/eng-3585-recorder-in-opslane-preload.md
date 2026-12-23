## ENG-3585: the agent run recorder for Opslane is now set in its preload (2026-12-23)

Opslane found no agent run records on #4744, with the setting in `opslane.yml` and then also in `test-env/Dockerfile.backend` (#4754).
The recording of run 3463 shows that the chat turn answered 200 and ran the browser tool, so the turn was not refused.
The recorder does write through `.opslane/aws-local.cjs` to a plain http endpoint when the setting is on.
So the setting most likely does not reach the app. The preload does reach it (the local database works), so it now sets it,
only when `DYNAMODB_ENDPOINT` is set. The Dockerfile line is removed. Not proven until Opslane tests an agent run again.
