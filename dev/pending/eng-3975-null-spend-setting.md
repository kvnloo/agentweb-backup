## ENG-3975: Zoma on Databricks: an unused budget sent as null no longer asks for a browser approval (2026-12-29)

From Databricks, a Google, X or LinkedIn edit with an unused spend setting sent as `null` asked the user to approve it in the browser, although the tools drop such a `null` (ENG-3972). `needsDatabricksApproval` now ignores a `null` for the spend settings each tool drops, listed in `zomaDatabricksApproval.ts`. A `null` for any other name still counts: LinkedIn's `end_time`, an unknown name, or a setting added later without extending the list. Meta edits are unchanged.
