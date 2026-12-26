## ENG-3769: a new campaign without spend keeps its measurement report schedule for 14 days (2026-12-26)

- The job in `backend/src/mcp/zomaReportSchedule.ts` stopped a schedule as `dormant` at the first report, 7 days after
  the launch, when there was no spend yet. A campaign that began to spend on day 8 never got its report.
- Now a schedule launched less than 14 days ago is looked at again a week later. After 14 days without spend it goes
  dormant, as before.
- Measurement reports are still off in production (`ZOMA_MEASUREMENT_REPORTS_ENABLED`).
