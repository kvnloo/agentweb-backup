## ENG-2747: Databricks approval: clicking Approve makes the change (2026-12-21)

- **What changed.** A Databricks preview of a change that can raise spend is now kept for 15 minutes
  (`mcp/zomaApprovalStore.ts`). When the signed-in owner clicks Approve on the approval page, Zoma makes the change
  itself (`mcp/zomaApprovalExecution.ts`) through `handleAuthenticatedMetaToolkitCall`, as the caller that
  previewed it, with the previewed arguments plus `confirm`, `preview_token` and the approval code. That is the
  same path an agent confirm takes: billing gate, metering and read-back all apply. The page shows the result. The
  agent's later confirm without a code gets the stored outcome (not made again, not metered again), or
  `AWAITING_APPROVAL` / `APPROVED_IN_PROGRESS`.
- **Why.** Manan judged link + Approve + copy code + paste in chat too much friction. Databricks does not pass
  MCP elicitation through for external servers ("Not supported", docs.databricks.com/aws/en/ai-gateway/mcp-protocol-support),
  so approving inside the chat is not possible. Their own approvals use the same link-then-retry shape.
  The per-user daily raise allowance (Harsha said yes) is deferred until we know how often Databricks users raise spend.
- **Storage (Harsha approved, 2026-12-21).** One new item kind in the existing `AW-ZomaDeviceAuth` table:
  `approval#<sha256(preview_token)>` with userId, toolName, previewed args, caller ids (never a token), status,
  outcome, expiresAt. TTL = preview expiry + 1 day. Claims are conditional (`pending` and unexpired → `executing`),
  so a double click or refresh makes the change once.
- **Fallback.** If the preview cannot be kept (store error, args over 100k chars), the link carries no `x` flag and
  Approve shows the approval code exactly as before. Cuts (`spend_cannot_rise`) are not kept; they skip the link.
- **Gotcha.** `zomaApprovalExecution` loads the gateway lazily: importing it from `routes/zoma.ts` pulled every
  ad-platform toolkit into the routes module (eng3135.zomaGoogleConnect failed to load).
