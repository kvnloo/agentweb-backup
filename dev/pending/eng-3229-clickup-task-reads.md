## ENG-3229: reading one ClickUp task downloaded the whole workspace (2026-12-04)

Symptom: a customer's agent turns on ClickUp tasks kept ending in "I hit the time limit" and needed "continue" again and again.

Cause: `readClickUpTask` called `listTasks`, which pages every task in the workspace and then fetches each task without attachments one by one (the list pages do not carry them), and it did that again for every file in the call. In a 718-task workspace that is about 700 requests and 60 to 80 seconds per task; production reads of 4 and 5 tasks took 284 to 413 seconds, and one ran 700 seconds, past the 10 minute turn cap. Knowledge base search and the file listing paid the same cost.

Fix: `listTaskSummaries` (list pages only, one request per 100 tasks) for reads, search and the file listing; one read call fetches the list once and then only the tasks asked for. `listTasks` (with the per-task attachment fetch) is used only by the Knowledge Bases page route, which shows attachments. The file listing no longer reports `attachmentCount`.

Second defect: a task read carried no custom fields, so the agent said tasks lacked values they had. `readTaskContent` now lists every custom field (`utils/clickUpCustomFields.ts`). ClickUp documents how to write each field type but not what a read returns; drop-down values are accepted as option id or order index, and unknown shapes are shown raw.

Not changed: tasks are still matched by name (the first of several tasks with the same name wins); the Knowledge Bases page is still slow in large workspaces.
