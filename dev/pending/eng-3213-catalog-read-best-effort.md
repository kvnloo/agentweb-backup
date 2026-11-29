## ENG-3213: Pixel health keeps firing state when a catalog pixel read fails (2026-11-28)

`meta_event_source_get_health` now treats a failed catalog `external_event_sources` read as best-effort: it returns the pixel firing state with `connected_catalogs: null`, `healthy: null` and a `connected_catalogs_reason`, matching the business-read path from ENG-3211.
