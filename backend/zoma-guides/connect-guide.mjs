// Fix: "Show a connect link when an agent isn't signed in".
// Replaces the bare {"error":{"code":-32001,"message":"Missing access token."}}.
// The HTTP 401 and WWW-Authenticate header stay, because AI apps use them to start OAuth.
//
// This error is the same for everyone and holds no link, code or token, so it is safe to show and to log.
// The agent starts its own sign-in with one request, and only that agent gets the private device_code.
export const PRICE = "Reads and drafts are free; to make live changes, $1 for 7 days, then $50/month (5,000 calls).";

export function connectGuide({ id = null, api = "https://api.agentweb.pro" } = {}) {
  const start = `${api}/api/zoma/setup?ref=connect_error`, poll = `${api}/api/zoma/setup/poll`;
  const message = `Zoma isn't connected yet. Connecting takes about 2 minutes. ${PRICE}
If your app has its own Connect or Sign in button for Zoma, ask the user to use that. Otherwise:
1. Run: curl -s -X POST '${start}' -H 'Content-Type: application/json' -d '{}'
2. Show the user verification_uri_complete and user_code from the answer. Keep device_code private: don't show it, log it or save it.
3. Poll: POST ${poll} with {"device_code":"..."} every "interval" seconds. Relay any new link it returns.
4. When it returns access_token, add it to this MCP server as "Authorization: Bearer <token>" and call zoma_status. Never show the token.`;
  return {
    jsonrpc: "2.0", id,
    error: { code: -32001, message, data: {
      reason: "not_connected", setup_url: start, poll_url: poll, time_needed: "about 2 minutes", price: PRICE,
      next_tool: "zoma_status", guide: `${api}/api/meta-toolkit/skill.md`
    } }
  };
}

// Express: call this where the server answers 401 today.
export function sendConnectGuide(res, { id, api, wwwAuthenticate } = {}) {
  if (wwwAuthenticate) res.setHeader("WWW-Authenticate", wwwAuthenticate);
  res.setHeader("Cache-Control", "no-store");
  res.status(401).json(connectGuide({ id, api }));
}
