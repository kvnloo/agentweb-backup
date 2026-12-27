## ENG-3833: Work plan refusals over MCP name the outside agent's own tools (2026-12-26)

- `emma_launch_work_plan`: when it refuses (another plan is active, the user declined the plan, two plans share a name, plan not found), the text names `emma_create_session` or `emma_launch_work_plan`. It used to name `launch_predefined_work_plan` and `force=true`, which an outside agent doesn't have. Emma's own chat tool keeps its text.
- `emma_answer_work_plan_input` with an unknown request ID says that no open question has this ID and that nothing was saved, and points to `emma_get_session`. It used to say "already submitted". A second answer to the same request is still refused. A session without any question gives the same answer as an unknown ID.
- The ID is now checked before the values, in the chat and on a shared chat link. An answer without an ID is refused; before, it was saved without checking whether the question was still open.
