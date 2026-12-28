## ENG-2917: Zoma optimization-event check for existing ad sets (2026-11-15)

- New read-only Zoma toolkit tool `meta_optimization_event_check` (in `backend/src/mcp/metaToolkitHealth.ts`, beside `meta_account_health` / `meta_learning_phase`). Per ad set it returns the optimization event, 7-day spend, and how many of those conversions Meta attributed to the ad set. Verdicts: `ok`, `low_volume` (fewer than 50 in 7 days), `no_events` (spend with none), `not_judged`.
- One Graph read: `act_<id>/adsets` with `insights.date_preset(last_7d){spend,actions,conversions}` nested in `fields`, through the existing `readToolkitMetaAccountGraph` seam. No agentModeService change, no storage.
- Evidence is ad-set insights on purpose. A pixel-wide count from `/stats` lets a busy sibling ad set vouch for a dead one.
- Counting reuses `resolveOptimisationEvent` + `INSIGHTS_FAMILY_BY_OPTIMISATION` and `collapseActions` (family maximum, never a sum of aliases).
- Meta lists Schedule, Submit application, Contact and Subscribe under `conversions` (`schedule_total`), not `actions`. The check reads both and takes the larger number.
- `not_judged` rows carry no `events_7d`. No delivery, a custom event (`OTHER` / custom conversion) and events with no insights family (`SEARCH`, `CONTENT_VIEW`, ...) are not counted, so "could not count" never reads as zero.
- Not proven live: the nested-insights field expansion against a real account, and whether 200 ad sets with nested insights trips Meta's "reduce the amount of data" error on a large account (`campaign_id` narrows the read). Authenticated prod probe waits on the ENG-2405 fixture.
- An ad set whose insights carry `app_custom_event.*` actions and whose counted total is under 50 is `not_judged`: the shared family map (`metaActionFamilies.ts`, also used by `metaTrackingMonitor`) does not count app spellings, so the total could be short. The map itself is unchanged.
- The `no_events` note lists possible causes (little delivery, reporting delay, event not firing, wrong event). Zero attributed conversions alone does not show a tracking fault.
- An ad set with a `custom_conversion_id` is `not_judged` even beside a standard event: Meta may send it with `PURCHASE`, and that count is of every purchase.
