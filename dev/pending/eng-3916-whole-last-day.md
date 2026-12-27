## ENG-3916: change history and pixel stats include the last day of the window (2026-12-27)

Meta reads a day (YYYY-MM-DD) as its first second in UTC. `ads_account_get_activity_logs` and `ads_get_dataset_stats` passed `until` and `end_time` on as given, so the last day was missing and a window of one day was empty. A day is now sent as the start of the next one. Meta also ignores `until` on the activities edge when `since` is missing; the week before `until` is asked for then.
