## ENG-3880: an answer with success: false is a failed call for outside agents (2026-12-27)

- Most Emma tools put a refusal only in the text (`{"success": false}`, or only `{"error": "..."}`), so over MCP the call counted as successful. `mcpServerCore.ts` now adds `isError: true` for API key and OAuth callers. The text is the same, and Emma's own calls are unchanged.
- An answer that asks for a confirmation (`requiresConfirmation`, `requires_confirmation`, `awaitingUserConfirmation`) stays a successful call. A new tool that asks for one with `success: false` must set one of these.
