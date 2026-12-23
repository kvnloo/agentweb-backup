## ENG-3533: text the agent types into a web page is masked in run telemetry (2026-12-23)

`Dev-AW-LoopEvents` stored what the agent typed with `playwright_browser_fill_form` and `playwright_browser_type`, passwords included. The recorder masked by key name, and a form field arrives as `{ name, ref, value }`. Two rows held it: `agent_tool_failed` (`failedArgsJson`, sometimes `errorMessage`) and `agent_decision` (`toolArgsPreview`), which is written for successful calls too.

`backend/src/utils/browserTypedValues.ts` now masks both. It keeps the keys that describe a field and masks everything else, because models invent argument names. Rows written before this change are not altered. Code passed to `playwright_browser_run_code` or `playwright_browser_evaluate` is still stored as sent.
