## ENG-3610: Opening many Zoma sessions no longer uses up the limit for tool calls (2026-12-23)

- `initialize`, `tools/list` and `GET /tools` now count in their own per-credential bucket (`meta-toolkit:connect:…`); tool calls count in `meta-toolkit:call:…`. Both keep the same number (60 a minute, or the API key's own limit).
- Why: each new agent session costs two requests, so 30 sessions a minute on one credential left nothing for tool calls.
- Unchanged: the per-IP limit, sign-in checks, and the 429 answer.
