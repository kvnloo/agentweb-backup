## ENG-3809: the measurement report no longer judges awareness and traffic campaigns on conversions (2026-12-26)

- `measurementFindings` gives no "no conversions" finding and no scale or pause advice for campaigns with a traffic, awareness, engagement or video objective. They stay in the campaign table.
- The report is still off in production (`ZOMA_MEASUREMENT_REPORTS_ENABLED`).
