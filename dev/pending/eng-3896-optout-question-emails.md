## ENG-3896: two scheduled chat emails ignored the opt-out (2026-12-27)

A schedule's emails about the owner's own runs must take their recipients from `resolveScheduleAlertRecipients` (`controllers/agentModeController.ts`), which knows `emailOptOut`. The email for a run that stopped on a question and the one that asks for variables worked it out themselves and wrote to the owner anyway. The LinkedIn reconnect email still goes to the owner on purpose.
