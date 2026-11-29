## ENG-3219: Zoma report schedule split into read and write tools (2026-11-28)

`zoma_report_schedule` is advertised as `zoma_report_schedule_read` (GET, readOnlyHint) and `zoma_report_schedule_write` (UPDATE / PAUSE / RESUME / STOP / SET_INDUSTRY) so no Zoma tool mixes reads and writes for the Claude connector directory. The legacy name still dispatches every action and is unlisted; report-email copy that names it is unchanged. Dark with the rest of the measurement reports (ZOMA_MEASUREMENT_REPORTS flag / allowlist).
