## ENG-3296: AgentSuite slack-start funnel events + internal daily line (2026-12-09)

Added `backend/src/services/slackStartFunnelEvents.ts`: seven typed slack-start funnel events on the existing loop-events table (loop `slack-start-funnel`, no new tables), each with product=agentsuite, org id and ms since submitted; plus pure `buildSlackStartDailyLine` for the internal ops channel. Call-site wiring follows ENG-3294/3295 flows.
