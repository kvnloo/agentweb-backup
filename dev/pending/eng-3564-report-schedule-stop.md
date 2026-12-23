## ENG-3564: A stopped Zoma report email stays stopped, and an empty account_id is refused (2026-12-23)

- The hourly report job set schedules without spend to `dormant` without checking that they were still active. A pause, stop or unsubscribe made during the job's Meta call was lost, and the next launch turned the emails back on. The write now only applies to an active schedule (`markDormant`).
- `zoma_report_schedule` with `account_id: ""` or `"act_"` changed every schedule. It is now refused. Leaving `account_id` out still means every schedule.
- Code: `backend/src/mcp/zomaReportSchedule.ts`. Measurement reports stay behind `ZOMA_MEASUREMENT_REPORTS_ENABLED` or the allowlist.
