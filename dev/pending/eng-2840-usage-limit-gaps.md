## ENG-2840: the usage limit now covers landing page generation and browser task starts (2026-12-08)

Found by auditing what outside agents can spend. Nothing checked the monthly limit on `/api/landing-pages/v0`
(generate, iterate, duplicate) or on starting browser work (`/api/tasks/:id/execute`, `/api/workflows/:id/run`,
`.../rerun`), from the portal or over MCP. They now use the same admission as `/api/emma/*`
(`requireUsageAdmission`): 429 with the usage-block copy. Publishing and reverting an existing page stay open.
Production at the time: no account that would be refused.

Blog article text booked to "system" when it came through the REST route; it now carries the customer.

**Not covered.** Task revisions (`/executions/revision`) stay open: the agent engine posts there itself after a run, to
reformat the report for email, with a token the backend cannot tell from the owner's. Gating it needs the engine to
identify those calls first. Batch-review rejection and Slack revision requests start revisions too. Deploy can still make
paid correction calls, but only for a draft that already exists. Scheduled runs do not pass these routes; browser tasks' image and video costs are still not recorded
(agent engine). Knowledge base search is still not recorded (no rate in the code).
