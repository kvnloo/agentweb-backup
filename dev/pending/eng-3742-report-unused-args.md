## ENG-3742: A report schedule change and the measurement report refuse an argument they don't use (2026-12-25)

`zoma_report_schedule_write` STOP with `ad_account_id` instead of `account_id` stopped the report email of every ad account; UPDATE dropped an `industry` sent with it. Each action now refuses what it doesn't use, before any schedule is read or changed. `zoma_measurement_report` refuses `time_range`, `campaign_ids` and other arguments it doesn't take instead of answering for 30 days and every campaign. Both use `unusedArgs`, so empty values still pass.
