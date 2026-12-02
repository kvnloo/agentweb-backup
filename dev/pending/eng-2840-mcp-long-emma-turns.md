## ENG-2840: an outside agent is told Emma is still working when a turn outlives the MCP wait (2026-12-02)

- The four MCP tools that send Emma a turn (`emma_send_message`, `emma_run_marketing_task`, `emma_answer_question_deck`,
  `emma_answer_work_plan_input`) wait 5 minutes for `POST /api/agent-mode/generate`. Giving up closes only the MCP side: the route does not
  notice (its `req.on('close')` does not fire for an aborted POST), so the turn keeps running and keeps acting.
- Before: the caller got a bare error. For `emma_run_marketing_task` on a new task it did not even get the task id, so a retry started a
  second session and could repeat real actions.
- Seen in production 3 times in the 14 days of log retention. On 2026-12-01 the caller got the error at 17:16:48 UTC while Emma went on
  searching LinkedIn and adding leads to a list until 17:17:59.
- Now, only when our own wait runs out:
  - the three session tools answer `{content, stillBuilding: true, waitTimedOut: true, sessionId}`, the shape the route already uses for a
    detached build;
  - `emma_run_marketing_task` answers `status: "running"`, `completion_confirmed: false` and its `task_id`;
  - both say not to send the request again, and to read `emma_get_session` until `isGenerating` is false.
- Any other failure is still an error. A timed-out self-call is now its own class (`SelfCallTimeoutError`) with the same message as
  before, so no other tool changes.
- The `emma_send_message`, `emma_run_marketing_task` and `emma_get_session` descriptions say this. `isGenerating` was already returned to
  the session's owner, and it covers other instances (the active-run guard is on in production).
- No new stored data, route or setting. The 5-minute wait is unchanged.
