## ENG-3969: from Databricks, removing a negative Google keyword needs the user's approval (2026-12-28)

- Without a negative keyword, ads show for its searches again, so its removal can raise spend. `google_ads_remove` is no longer on the list of tools that never need the browser approval (`zomaDatabricksApproval.ts`).
- Removing a normal keyword still needs no browser step: the preview reads the keyword and carries the code, as for a budget cut (`googleToolkitWrites.ts`).
