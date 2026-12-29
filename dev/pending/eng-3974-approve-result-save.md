## ENG-3974: after Approve on Databricks, the user sees the result even if saving it fails (2026-12-29)

- When the user clicks Approve, Zoma makes the change and then saves the result for the agent. A failed save showed the user a general error page although the change was made. Now Zoma tries the save three times, logs the failure and shows the real result (`zomaApprovalExecution.ts`).
- Still open: if all three tries fail, the agent keeps hearing that Zoma is making the change now. Another answer needs a new text.
