## ENG-3917: zoma_ads_report counts Schedule, Contact, Subscribe and a pixel's own events (2026-12-27)

Meta lists these only under the insights field `conversions`, not `actions`, so a report with such a `conversion_event` said 0 conversions, and a pixel event with capitals or spaces was refused. The report now also reads `conversions` when a `conversion_event` is given, and counts there only if no row has the event under `actions`. Without `conversion_event` nothing changes.
