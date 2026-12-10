## ENG-3292: Signup intent carries a product enum (zoma | agentsuite) (2026-12-09)

`zomaSignupIntent.ts` now mints/reads `<expiry>.as.<mac>` AgentSuite intents. Zoma intents are byte-identical; an AgentSuite intent is never a Zoma intent, so it cannot reach Zoma admission or the brand build. No caller wired yet.
