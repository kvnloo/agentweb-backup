## ENG-3846: emma_create_gtm_plan says which phase is wrong (2026-12-26)

- A phase or work item without a title is refused with its place, for example `phases[1]`, in the words the due date check already uses.
- When a work item is refused, the answer names `phase_id` only if that phase is in the plan or was made by this call. Before, it gave back an unknown ID, and a retry with it failed the same way.
