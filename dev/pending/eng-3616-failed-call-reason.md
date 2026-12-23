## ENG-3616: failed Zoma calls are recorded with a reason (2026-12-23)

- `recordMcpToolFailed` (`backend/src/services/mcpUsageEventsService.ts`) now saves the result's short error code (`errorCode`: from `errorClass`, `errorCode` or `errorType`, or `auth`) and HTTP status (`httpStatus`) on the `mcp_tool_failed` row. Error text and arguments are still never saved (ENG-3130).
- Rows written before this have neither field. A result without a code or status still leaves a row without a reason.
