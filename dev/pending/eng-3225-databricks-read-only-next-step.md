## ENG-3225: Zoma on Databricks is never offered a change (2026-12-01)

- Zoma is read-only for Databricks-origin OAuth clients (ENG-2747), but its `initialize` instructions and the "Next step:" line on every tool result still offered "a change — every change is previewed before it runs". On Manan's 2026-11-27 install test the model then offered to activate, re-budget and delete campaigns over the Databricks connection, which the gateway refuses.
- `handleMetaToolkitCall` now takes an optional `onCaller` callback, called once after authentication, so the route learns `databricksOrigin` without authenticating twice (authentication also spends the per-credential rate limit).
- For a Databricks caller, `zomaNextStep(..., { readOnly: true })` drops the change offer and says Zoma is read-only here; `zomaMcpInstructions(google, linkedin, true)` describes reporting only and says changes need Zoma connected from Claude, ChatGPT, Codex or Cursor. Every other caller gets byte-identical text.
- Not changed: error next steps (the read-only refusal already points at read tools), tool lists (already filtered by `databricksToolView`).
