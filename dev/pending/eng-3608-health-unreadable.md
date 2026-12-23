## ENG-3608: Zoma health reads refuse an answer they can't read (2026-12-23)

- `runMetaHealthTool` in `backend/src/mcp/metaToolkitHealth.ts` turned an empty answer, or an error body with HTTP 200, into "ads will not deliver", "0 ad sets" or "0 recommendations". It now gives the existing "Could not read ... from Meta" refusal.
