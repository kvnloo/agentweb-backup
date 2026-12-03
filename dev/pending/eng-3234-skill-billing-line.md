## ENG-3234: the Zoma agent guide no longer says billing is off (2026-12-03)

- `backend/docs/meta-toolkit-skill.md` (served at `/api/meta-toolkit/skill.md`) told agents "Billing is not enabled yet; usage is only recorded." Billing is on in production. It now says making ads live needs the Zoma plan, that `zoma_status` shows the plan line and its link, and that reads, drafts and paused creates are free until the plan starts.
- A write refused for the Zoma plan is relayed as given (it states the price); only a Meta connection refusal sends the agent to `zoma_status`.
- Text only; no code change.
