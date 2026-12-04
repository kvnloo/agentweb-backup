## ENG-3234: Zoma unified brand — no Emma/AgentWeb on Zoma surfaces (2026-12-02)

- Zoma emails (weekly report, measurement report, billing/receipts, password reset for
  `signupProduct=zoma` accounts) send as `Zoma <hi@updates.agentweb.pro>` via `emailService.sendZomaEmail`.
  Everything else still sends as AgentWeb.
- Password reset for a Zoma account: Zoma-branded email, and the link carries `&product=zoma` so the
  portal reset page shows the Zoma brand (portal companion PR). The brand comes from the stored
  `signupProduct`, never from the request.
- MCP `serverInfo.title` is `ZomaMCP` (was `ZomaMCP by AgentWeb`, #4293). `ZomaMCP` still distinguishes
  us from zoma.ai, which was #4293's reason.
- Left as-is on purpose: hostnames and addresses (api/app/docs.agentweb.pro, support@agentweb.pro,
  hi@updates.agentweb.pro). Moving those needs Zoma domains and is a separate decision.
- Builds on ENG-3233 (#4316 + portal#1348: Zoma sign-in screens, no Emma welcome email).
