## ENG-3576: the admin agent run page no longer shows passwords the agent typed into a web form (2026-12-23)

`backend/src/services/agentRunTrace.ts` builds the page, and the text for the task success judge, from chat history. It masked arguments by key name only, and a form field arrives as `{ name, ref, value }`. It now uses `maskBrowserTypedValues` (ENG-3533), so the typed text is `[redacted]` in the call's arguments, result and error. The result matters because Playwright's answer repeats the code it ran, typed text included.

Chat history itself is unchanged. A later page snapshot, or the agent's own message, can still repeat the typed text.

The Diagnostics panel reads the run events instead, and rows saved before ENG-3533 still hold typed text. `agentRunInspectorService.ts` now masks failed calls and argument previews when it reads them. If a row doesn't show what was typed (arguments missing, cut or nested too deeply), the whole message is hidden. The stored rows are unchanged.
