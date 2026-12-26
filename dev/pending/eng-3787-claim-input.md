## ENG-3787: AgentSuite reply claims refuse malformed requests (2026-12-26)

`POST /api/agentsuite/claim` (still off: `SLACK_START_PROVISION_ENABLED`) answers 400 when `channel`, `ts` or `agent` is not text or is blank, or when `ttlMs` is not a number. Send the Slack `ts` as text: as a number it loses its trailing zeros and names another message. Before, a bad `ttlMs` made a claim that never held, and a blank field got no answer.
