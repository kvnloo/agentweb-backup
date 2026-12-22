## ENG-3296: AgentSuite Slack provisioning sends its funnel events (2026-12-22)

`provisionAgentSuiteSlackConnect` now writes `slack_start_channel_created`, `slack_start_invite_sent` and
`slack_start_invite_blocked` to the loop-events table. It takes a required `submittedAt` and `orgId`, so each event
has its org and its time since the form was submitted. The steps are read from the Slack client's answers, because the
real client throws on an API error and the result of a thrown invite does not say that a channel exists. For the same
reason, the ops alert now names the invite step when the invite threw. Still switched off
(`SLACK_START_PROVISION_ENABLED`), and nothing calls it yet.
