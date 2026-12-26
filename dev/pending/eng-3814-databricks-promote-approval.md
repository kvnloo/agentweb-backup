## ENG-3814: from Databricks, promoting a post on a running X line item needs the user's approval (2026-12-26)

- `needsDatabricksApproval` let every X CREATE through, but a `PROMOTED_TWEET` on an ACTIVE line item delivers at once. Now only campaign, line item and ad post creates pass; anything else needs the approval.
- The arguments don't show the line item's status, so the X preview sets `spend_cannot_rise` when it is PAUSED, and the agent gets the code without the browser step. The preview token is bound to that status.
