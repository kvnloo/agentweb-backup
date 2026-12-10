## ENG-3293: AgentSuite Slack Connect provisioning decoupled from Emma (2026-12-09)

New `agentSuiteSlackProvision.ts`: own flag `SLACK_START_PROVISION_ENABLED` (default off), allowlist `SLACK_START_PROVISION_ALLOWLIST`, own token `AGENTSUITE_SLACK_BOT_TOKEN`; typed errors disabled/not_allowlisted/token_missing. Emma path unchanged. Dark: no caller yet.
