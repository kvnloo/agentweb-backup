## ENG-3840: emma_create_gtm_plan checks due dates and contacts (2026-12-26)

- The tool stored any text as a due date, and the status report then showed "Invalid Date". A date sent as a number failed with a 500 after the plan was already made.
- Due dates, contacts, titles and descriptions now go through `workItemBody` in `gtmTools.ts`, the function `manage_gtm_items` uses, before the first request is sent.
