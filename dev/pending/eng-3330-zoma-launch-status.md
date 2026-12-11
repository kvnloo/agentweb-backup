## ENG-3330: Zoma launch status accuracy classifier (2026-12-10)

Pure `backend/src/mcp/zomaLaunchStatus.ts` classifies staged launch results (campaign, ad set, creative, ad, submit) as success, partial, or failure. Any non-2xx, missing id, or platform rejection names the failed stage, lists created ids, and never yields a success message. Not yet wired into the write path. Mocked contract tests only.
