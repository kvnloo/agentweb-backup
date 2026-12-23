## ENG-3574: A wrong action on a Zoma read tool no longer asks for a change preview (2026-12-22)

`zomaErrorNextStep` (`backend/src/mcp/zomaNextStep.ts`) took any message with "PREVIEW" or "preview_token" for a change preview that had
expired. An unknown action, or `confirm` / `preview_token` sent to a tool without a preview, now gets the general next step.
The same goes for arguments refused before any preview is made, such as activating a campaign and changing its budget in one call.
