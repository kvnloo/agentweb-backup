## ENG-3600: Zoma over HTTPS uses arguments sent beside `args` (2026-12-23)

`POST /api/meta-toolkit/tools/<name>/call` read tool arguments only from `args` and dropped anything beside it without saying so. A `confirm` there answered with a new preview every time, and an `account_id` there could read the default account. The route now uses a field beside `args` when the tool advertises an argument of that name. `args` wins when both carry it. MCP is unchanged.
