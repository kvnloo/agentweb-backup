## ENG-2747: Databricks budget cuts skip the browser approval (2026-12-21)

- Why: on prod the approval flow was open link → Approve → paste code back, for every spend change, including a
  $31 → $30 cut. Harsha's Dec 16 condition covers increases and activation only, so a proven cut now skips it.
- `mcp/zomaSpendDirection.ts` `spendCannotRise(changes, requestKeys)`: true only when the provider's own change
  classification (the shadow risk-policy one) has a `budget_decrease` and every other change is pause / name /
  targeting, and every spend-bearing request key is a budget or spend limit. Unread current amount → classified as
  an increase → false. Bids, costs and schedules are never a proven cut.
- Meta, Google, X and LinkedIn writes compute it at preview time and pass `spendCannotRise` to `previewResponse`,
  which adds internal `spend_cannot_rise: true`. YouTube and the other Meta write tools (catalog, audiences,
  experiments, boost, lifecycle) don't, so they keep the link whenever they need approval.
- `withDatabricksApprovalLink`: a marked preview gets `approval_required: false` and `approval_code` (HMAC of user +
  preview_token, the same code the page would show) instead of `approval_url`. The confirm path is unchanged: the
  gateway still checks the code. The preview token binds the current amounts (Meta `priorState`, other providers
  `state`), so if the budget moves after the preview, the confirm gets a new preview instead of running.
- The gateway's exit now strips both `review` and `spend_cannot_rise` (`withoutPreviewInternals`, was
  `withoutChangeReview`).
- Still open with Harsha: remember a click for 15 min (no code), and a per-user daily raise allowance.
