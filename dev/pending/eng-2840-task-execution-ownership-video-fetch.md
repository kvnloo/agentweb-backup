## ENG-2840: Task routes act only on their own task's executions; video tools fetch caller links safely (2026-12-01)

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
- `mux_video_with_audio` downloaded both caller URLs with a plain `axios.get`, which followed redirects and had no size cap, so a
  private or metadata address was reachable and a huge body was held in memory. It now goes through `fetchCallerUrlBuffer`:
  - video at most 200 MB, audio at most 50 MB, 120 s each;
  - a refused URL gets the generic message.
- `generate_video` start and end frames (Omni path, and the Omni fallback after a Seedance failure) were also a plain `axios.get`.
  - Now: `fetchCallerUrlBuffer`, at most 20 MB, 30 s.
  - A non-image link is refused.
  - The caller gets a fixed text instead of the transport's error.
- Found while researching the W2-11 MCP tools. Emma chat reaches both video tools, and so does MCP through `emma_send_message`; the frame
  fetch is also reachable through `POST /api/emma/generate-video`.
- Proof:
  - New `tasks.executionOwnership.test.ts`: 11 tests, covering two tenants and the routes' own paths.
  - Guarded-fetch tests added to `voiceoverService.test.ts` and `videoGeneration.test.ts`.
  - Run against the old code, 17 of these tests fail.
  - All 41 suites that import the changed modules: 873 tests pass.
  - `npm run typecheck`: exit 0.
