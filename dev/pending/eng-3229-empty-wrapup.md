## ENG-3229: the forced time-limit wrap-up could end with no answer at all (2026-12-04)

Symptom: after a slow tool, a turn was forced to wrap up with minutes still on the clock and replied only "I hit the time limit for this request before I could finish everything".

Cause: the wrap-up call keeps offering the tools with `tool_choice: 'auto'` (a history with tool blocks is rejected by some providers without a tool list) and discards any call. When the model called a tool and wrote nothing, the empty-synthesis retry was suppressed ("the turn's time budget is spent") even with 170 to 300 seconds left. Production, 14 days to 2026-12-04: 19 time-budget wrap-ups, 8 of them ended this way.

What does not work (probed on the live models through `callLLM`): `tool_choice: 'none'` (gemini-3.8-flash still returned a tool call; Claude returned nothing when it wanted a tool), and removing the tool list while the history keeps its tool calls (gemini still called).

Fix: when a time-limit wrap-up returns only tool calls and a call still fits before the hard cap, ask once more with the history rewritten as plain text (`core/plainSynthesis.ts`) and no tools. The extra call runs at most once a turn, is sent once with no retry inside one wall-clock deadline (a retry with the full timeout could run past the hard cap, and the SDK timeout stops at the response headers), and is skipped after Stop, at the session limit and on work-plan answer turns. A reply that imitates the rewritten tool lines or repeats the instruction is discarded. The call is metered, counted against the session limit and added to the message usage. The step-budget wrap-up is unchanged: it has its own report of what ran (ENG-2778, ENG-2854). 7 further empty endings in the same 14 days came from that path.
