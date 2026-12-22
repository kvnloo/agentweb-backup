## ENG-3552: Zoma's LinkedIn reads and weekly report no longer say "nothing there" when LinkedIn's answer can't be read (2026-12-22)

- `linkedin_ads_read` turned a LinkedIn answer without a list into `count: 0`. Its list actions and `GET_ANALYTICS` now give the existing "LinkedIn could not ..." error.
- In the weekly report such an answer counted as a week without delivery. It is now a failed read: retried on the next tick, and shown as unreadable on the last one.
