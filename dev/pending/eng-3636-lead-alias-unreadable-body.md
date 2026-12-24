## ENG-3636: a lead we can't read on `/api/leads/public/:listId` gets the 500 and the alert, like forward-lead (2026-12-23)

- `/api/leads/public/:listId` is another address for `/api/webhooks/forward-lead`, but the unreadable-body rule from ENG-3628 only looked for `/webhook` in the path, so it answered 400 with no alert. The global error handler in `app.ts` now also matches a POST to `PUBLIC_LEAD_ALIAS_PATH` or to `/api/crm/public/leads/:listId`, the other public address for leads.
