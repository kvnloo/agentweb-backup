## ENG-3557: Zoma names the platform that failed, not Meta (2026-12-22)

When an X, LinkedIn, Google or YouTube Ads call throws, the agent used to be told "before Meta answered ... report it
rather than retrying". It now gets the right platform and the right next step: retry a read or a preview, check a
confirmed change before repeating it. Meta's own text is unchanged. The text is in `backend/src/mcp/zomaPlatformFailure.ts`.
