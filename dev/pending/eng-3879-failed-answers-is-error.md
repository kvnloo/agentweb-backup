## ENG-3879: an MCP answer with status "failed" is a failed call (2026-12-27)

The plan, schedule, post, article and landing page tools answered some failures
with `status: "failed"` but without `isError`, so MCP reported a successful
call. They now set it, through `failed()` in `publishWorkflowTools.ts` and in
`landingWorkflowTools.ts`. The text of the answers is unchanged.

`emma_review_site` and the `success: false` answers in `apiTools.ts` still don't
set it.
