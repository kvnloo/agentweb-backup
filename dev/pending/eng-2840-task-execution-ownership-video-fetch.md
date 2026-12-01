## ENG-2840: Task routes and Emma's revisions act only on their own task's executions; video and revision fetches are guarded (2026-12-01)

- Four task routes checked that the caller owns the task named in the path, then loaded the execution by its id alone. Execution ids are
  millisecond timestamps (`Date.now()`), so they can be guessed. Each route now acts only on an execution of that task. A foreign
  execution answers exactly like a missing one, before any read, model call or write:
  - `POST /api/tasks/:taskId/executions/:executionId/update-knowledge-base`:
    - Before: another account's execution (result, error and result-file contents) went into a model prompt, and the output was saved
      into the caller's own task knowledge base. The foreign execution was also stamped `knowledge_base_updated_at`.
    - Result files are now read through the SSRF-guarded caller-URL fetch: 5 MB per file, 15 s. They were a plain `axios.get` with no
      limits.
  - `PUT /api/tasks/:taskId/executions/:executionId/kill`: could stop another account's running execution.
  - `PUT /api/tasks/:id/executions/:executionId/interactions/:interactionId`: could answer another account's pending question, and
    returned that execution in full.
  - `GET /api/tasks/:id/executions/:executionId` with a temporary `task-` id (workflow tasks) skipped the owner check. The execution's
    own `userId` is now checked; an admin may still read it, as on the other branch.
- More routes of the same kind, found by the PR review:
  - `PUT /api/tasks/:id/executions/:executionId` (feedback), `PUT .../archive` and `PUT .../unarchive`:
    - they wrote to any execution id and returned the whole row (`ALL_NEW`), and an unknown id created a row;
    - now the execution must belong to the task, and the check runs before the write.
  - `POST /api/tasks/:id/executions/revision`: `original_execution_id` could name another task's execution, whose result files went into
    the revision prompt. It must now belong to the route's task.
  - `POST /api/tasks/executions/update-report`: the storage task id came from the body. It is now always the execution's own task.
  - Emma's `create_revision` (also `POST /api/emma/revision`) had no ownership check at all. It listed another account's result files
    (names and URLs) and queued a revision on their task. Now:
    - only the task's owner or an admin may revise it, as on the portal route;
    - the execution must belong to the task;
    - a foreign task or execution answers like a missing one.
  - The report revision service read the caller-given report URL with a plain `axios.get`, and the model's revision of it came back to
    the caller. It now goes through the guarded fetch (5 MB, 15 s).
  - Emma's previous-task context (`getPreviousTaskResults`) attached the newest results of any task id named in the session. It now
    uses only the caller's own tasks.
  - "Execution not found for this task" told a caller that a guessed id exists, and two of those routes need no login. A missing
    execution and another task's execution now get the same answer.
  - A revision's `original_execution_id` must be text.
- `mux_video_with_audio` downloaded both caller URLs with a plain `axios.get`, which followed redirects and had no size cap, so a
  private or metadata address was reachable and a huge body was held in memory. It now goes through `fetchCallerUrlBuffer`:
  - video at most 200 MB, audio at most 50 MB, 120 s each;
  - a refused URL gets the generic message.
- `generate_video` start and end frames (Omni path, and the Omni fallback after a Seedance failure) were also a plain `axios.get`.
  - Now: `fetchCallerUrlBuffer`, at most 20 MB, 30 s.
  - A link with a clearly non-image type is refused. A frame served with no type or as octet-stream is sent as PNG, as before.
  - A mux whose other download failed now removes the file it already wrote to /tmp.
  - The caller gets a fixed text instead of the transport's error.
- Found while researching the W2-11 MCP tools. Emma chat reaches both video tools, and so does MCP through `emma_send_message`; the frame
  fetch is also reachable through `POST /api/emma/generate-video`.
- Proof:
  - New `tasks.executionOwnership.test.ts` and `emma.createRevisionOwnership.test.ts`, covering two tenants, the owners' own paths and
    the admin path.
  - Guarded-fetch, frame-type and cleanup tests added to `voiceoverService.test.ts` and `videoGeneration.test.ts`.
  - Mutation checks: 17 tests fail with the first round of fixes removed, and 14 fail with the second round removed.
  - All 68 suites that import the changed modules: 1,054 tests pass.
  - `npm run typecheck`: exit 0.
