## ENG-3216: load_browser_cookies reports unavailable instead of throwing when it cannot inject (2026-11-28)

- `load_browser_cookies` used to throw when no `browser_run_code` tool was available; that was a third of its calls and was filed as a handler bug.
- It now returns `success: false, unavailable: true` with the saved-cookie count and no throw, so the model does not claim the saved session is active.
- No false "deferred" promise: without a run-code tool the automatic pre-browser load would hit the same branch, so cookies would never load (CodeRabbit on #4285). Emma's own `browser_`-named internal tools no longer count as a browser (Opslane P1 on #4285).
