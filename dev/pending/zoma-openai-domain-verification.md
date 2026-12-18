## Zoma: OpenAI plugin domain verification (2026-12-15)

- `GET https://api.agentweb.pro/.well-known/openai-apps-challenge` returns the token issued in the OpenAI Platform plugin dashboard (Plugins > Zoma > MCPs > Connect > Domain verification), as plain text, with no authentication. The dashboard needs it to connect the Zoma MCP server for the ChatGPT plugin directory submission.
- The token is public by design. If OpenAI issues a new one (for example, a new plugin), update `OPENAI_APPS_CHALLENGE_TOKEN` in `backend/src/routes/openaiAppsChallenge.ts`.
