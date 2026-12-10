## ENG-3297: AgentSuite spend/publish approval gate (2026-12-09)

Added `backend/src/services/agentSuiteApprovalGate.ts`: task-scoped approval records (requester, action class, payload hash, channel, expiry), Approve/Reject Block Kit builders (placeholder text), and request/decision/execution audit via the existing `recordAdminAudit` log pattern. Store is injected; durable store held at the database gate.
