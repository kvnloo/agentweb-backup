## ENG-3590: Unsubscribing from the Zoma measurement report also covers new ad accounts (2026-12-23)

- The unsubscribe link and STOP only changed schedules that existed. A launch in an ad account without a schedule created a new active one, so the emails came back. When every schedule a user has is stopped, the new one is now saved as stopped, and RESUME turns it on.
- A user with one ad account who stops only that account's report is treated the same way: the launch answer says the report is stopped and how to resume it.
- Code: `enrollReportSchedule` in `backend/src/mcp/zomaReportSchedule.ts`. Measurement reports are still off in production.
