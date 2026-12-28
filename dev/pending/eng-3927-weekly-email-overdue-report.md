## ENG-3927: a stuck measurement report no longer holds back the weekly Zoma email (2026-12-28)

A customer with an active measurement-report schedule does not get the weekly email. When that report could not be built, for example because the Meta login was revoked, the schedule stayed active and due, so the customer got neither email. `hasActiveReportSchedule` now ignores a schedule that is more than one day overdue. The schedule itself does not change.
