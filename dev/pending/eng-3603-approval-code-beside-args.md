## ENG-3603: A Databricks approval_code sent beside `args` is used (2026-12-23)

`approval_code` is advertised only to Databricks callers (`databricksToolView`), so the route's check of names beside `args` (ENG-3600) did not know it and dropped it: a spend-raising confirm was refused although the user's code was valid. The check now uses the Databricks view of the tools. The gateway already removes the field for other callers.
