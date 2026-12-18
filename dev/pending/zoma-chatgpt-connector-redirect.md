## Zoma ChatGPT app keeps the shared authorize endpoint (2026-12-15)

- OpenAI saves a ChatGPT app's OAuth settings (endpoints and the DCR client) when the app's draft is created. Reconnect and every later sign-in reuse them; re-uploading the plugin ZIP does not refresh them, and replacing the MCP server on an existing plugin is refused ("Create a new plugin to change MCP servers").
- The Zoma ChatGPT app was created before Zoma had its own authorization server, so it keeps calling `/oauth/authorize` with no `resource` and got Emma's consent page.
- `/oauth/authorize` now treats a request with no `resource` whose redirect URI is the Zoma ChatGPT app's (`https://chatgpt.com/connector/oauth/AymfhyoHiI15`, `ZOMA_CHATGPT_CONNECTOR_REDIRECT_URIS` in `oauthRoutes.ts`) as Zoma. A `resource` the client sends still wins; other redirect URIs are unchanged.
- If the Zoma ChatGPT app is ever recreated, its new redirect URI (shown as "OAuth redirect URI" on the plugin's MCP tab) must be added to that set, or the new app's fresh discovery will use `/oauth/zoma/authorize` and need nothing.
