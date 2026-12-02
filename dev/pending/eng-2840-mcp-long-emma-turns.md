## ENG-2840: an outside agent is told Emma is still working when a turn outlives the MCP wait (2026-12-02)

- The four MCP tools that send Emma a turn (`emma_send_message`, `emma_run_marketing_task`, `emma_answer_question_deck`,
  `emma_answer_work_plan_input`) wait 5 minutes for `POST /api/agent-mode/generate`. Giving up closes only the MCP side: the route does not
  notice (its `req.on('close')` does not fire for an aborted POST), so the turn keeps running and keeps acting.
- Before: the caller got a bare error. For `emma_run_marketing_task` on a new task it did not even get the task id, so a retry started a
  second session and could repeat real actions.
- Seen in production 3 times in the 14 days of log retention. On 2026-12-01 the caller got the error at 17:16:48 UTC and the turn kept
  going: Emma added leads to a list at 17:17:18 and finished the reply at about 17:17:59.
- Now, only when our own wait runs out:
  - the three session tools answer `{content, stillBuilding: true, waitTimedOut: true, sessionId}`, the shape the route already uses for a
    detached build;
  - `emma_run_marketing_task` answers `status: "running"`, `completion_confirmed: false` and its `task_id`;
  - both say not to send the request again and to follow it with `emma_get_session`. `isGenerating` true means still working; false or
    missing with no new reply is not proof it finished (deck writes before the session lock, the 600 s cap and automatic continuations can
    all read false while work goes on).
- Any other failure is still an error. A timed-out self-call is now its own class (`SelfCallTimeoutError`) with the same message as
  before, so no other tool changes.
- The five tool descriptions involved say this. `isGenerating` was already returned to the session's owner; with the active-run guard (on
  in production) it covers interactive turns on other instances, not automatic continuations.
- `emma_get_session` on a long session, for outside agents (`mcp/server/sessionForAgent.ts`):
  - the public sanitiser nulls everything past 10,000 values, in order, so a long session came back with its newest messages and
    `isGenerating` as `null`, which is exactly what a caller following a turn needs;
  - now the state fields go first and the budget is spent from the newest message back: a message too big to fit whole keeps its role,
    text and time (`detailsOmitted: true`), and only what does not fit even so, the oldest, is left out and counted in
    `omittedEarlierMessages`; the newest message is always kept;
  - sessions within the budget, and in-process callers, get every message whole, as before.
- The work-plan verifier probe now fails an answer whose turn was still running when the wait ended (the answer is saved first, so its
  read-back alone would pass).
- No new stored data, route or setting. The 5-minute wait is unchanged.
- Review: one fresh review returned FIX FIRST (long sessions, over-strong wording, the probe) and the check of those fixes found one more
  (a heavy reply pushed itself and everything older out); both are fixed here. The cases where `isGenerating` reads false during ongoing
  work are handled by wording only.
- Proof: new tests use the real sanitiser on a 3,000-message session (they fail without the fix); one real 5-minute run against a local
  late-answering server answered "still working" at 300 s, the turn was sent once and the route finished afterwards.
