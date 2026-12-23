## ENG-3571: A Meta video that is not ready gets its own next step again (2026-12-22)

After ENG-3565, a video Meta was still processing (or could not process) came with "re-read the object before retrying". `videoResult` in
`backend/src/mcp/metaToolkitCreatives.ts` now sets `next_step` to the instruction already in its message: re-check with the video id, or
check the file and upload it again.
