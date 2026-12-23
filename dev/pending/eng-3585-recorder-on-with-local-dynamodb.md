## ENG-3585: the agent run recorder is on when the app uses a local DynamoDB (2026-12-23)

Opslane found no agent run records on #4744. Its run 3482 looked inside the container: `AGENT_RUNTIME_SPINE_ENABLED` is not in
the app's environment, although `opslane.yml` sets it, and `/opslane/aws-local.cjs` is Opslane's own copy, not the file in our repo.
`DYNAMODB_ENDPOINT` is there. So `isAgentRuntimeSpineEnabled()` now also returns true when `DYNAMODB_ENDPOINT` is set and
`AGENT_RUNTIME_SPINE_ENABLED` is not. An explicit value wins, so `test-env/docker-compose.yml` still turns the recorder off (ENG-3589).
Production has no `DYNAMODB_ENDPOINT`, so nothing changes there. The Dockerfile line from #4754 did not help and is removed.
