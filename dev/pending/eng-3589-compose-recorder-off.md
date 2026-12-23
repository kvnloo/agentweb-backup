## ENG-3589: Docker test environments don't record agent runs (2026-12-23)

#4754 (ENG-3585) turned the agent run recorder on in `test-env/Dockerfile.backend` so Opslane has run records.
`test-env/docker-compose.yml` builds the same image, but those environments use production's AWS account, so their
runs would have been saved in `Dev-AW-LoopEvents`, which production's daily agent-mode job reads. The compose file
now sets `AGENT_RUNTIME_SPINE_ENABLED` to false. To record runs in one environment, set it to `true` in the
shell on the instance where you run `docker compose up`; a value in `.env.test-env` has no effect, because `environment` wins over `env_file`.
