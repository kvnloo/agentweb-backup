## ENG-3971: catalog recommendations find an active pixel past the 20th (2026-12-29)

- `meta_event_source_get_recommendations`, for a catalog without an event source, now looks at the 20 available pixels that fired last, not at the first 20 Meta lists. Before, it could say that no pixel fired in the last 24 hours although one had (`metaToolkitEventSources.ts`).
