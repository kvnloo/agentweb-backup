## ENG-3823: AgentSuite, a rejection ends earlier approvals of the same task (2026-12-26)

`authorizeTaskAction` took any approval that was still valid, so an approval kept counting after the person rejected a later request for the same task and action class. Now only approvals given after the last rejection count. Nothing calls the gate yet.
