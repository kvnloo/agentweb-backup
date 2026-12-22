## ENG-3523: AgentSuite tries the next Slack channel name when the real client throws `name_taken` (2026-12-22)

`hardenSlackConnectClient` only looked for `name_taken` in a returned response. The real
`@slack/web-api` client throws API errors, so a taken channel name failed provisioning on the first
try. A thrown `name_taken` now moves on to `-2`, `-3` and so on, up to `maxNameAttempts`. Any other
thrown error still stops at once.

Still dark: `SLACK_START_PROVISION_ENABLED` is off.
