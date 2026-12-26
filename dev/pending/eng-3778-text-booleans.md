## ENG-3778: Zoma refuses a true/false argument sent as text (2026-12-26)

Some clients send `confirm: "true"` as text. Every tool read that as "not confirmed" and answered with a new preview each time, so the change was never made and the agent couldn't tell why. The gateway (`mcp/metaToolkitGateway.ts`) now refuses `confirm`, `confirm_in_use`, `update_only` and `include_inactive` when they aren't `true` or `false`, before anything is read, sent or billed. It doesn't convert the text, so text never confirms a change.
