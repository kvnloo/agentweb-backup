## ENG-1611: list_tasks and list_lead_lists answer in pages (2026-12-26)

- `list_tasks`, `list_lead_lists` and `list_scheduled_chats` always ask for one page: 50 rows by default, 200 at most, answer `{ items, nextCursor }`.
- The routes (`GET /api/tasks`, `/api/crm/lists`, `/api/agent-mode/scheduled-chats`) still answer the plain array when neither `limit` nor `cursor` is sent. The portal relies on that.
- `getTasksByUserId` makes three reads per task. A paged route reads the rows with `getTaskRowsByUserId`, cuts the page, then calls `addTaskDetails` on that page only.
- The rows themselves are still all read on every call, because the cursor is an offset. Bounding that too needs a cursor per org member.
- An outside agent's answer is nulled past 10,000 values (`publicResponseSanitizer.ts`), so `listPageForCaller` ends its page before that and points `nextCursor` at the first row left out. A page can hold fewer rows than `limit`; only a null `nextCursor` means the end.
