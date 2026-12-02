## ENG-2747: Every Zoma toolkit argument now has a description (2026-11-30)

- **Before:** 34 of the 75 public Zoma tools had at least one argument with no description (68 arguments in all; for example `limit`/`after` paging, `pixel_id`, `study_id`, product `name`/`availability`, Google `entity_type`/`name`, X `action`/`campaign_id`). mcptry scores "share of tools whose arguments are all described" (up to 4 of its 15 tool-quality points), and agents pick arguments better when each one says what it is.
- **After:** every top-level argument of every toolkit tool (Meta, Google, X, LinkedIn, report schedule, audiences) carries a description, and `eng2747.toolkitArgDescriptions.test.ts` fails the build if a new one ships without one.
- **Schema only:** no argument, enum, required list or behaviour changed. Text only, checked against each handler (defaults such as paging 100 / activity log 50 / ALL / ALL_ON_TWITTER come from the code).
- **Rollback:** revert the merge commit.
