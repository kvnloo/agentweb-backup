## ENG-3254: Step-capped scheduled runs with no misses count as delivered (2026-12-08)

A scheduled run that hits the step cap (terminationReason iteration_limit) but met every required function and keyword is now scored delivered instead of filing "Scheduled Chat Failed". session_limit pauses and capped runs with any miss still fail. Helper: backend/src/utils/scheduledRunDelivered.ts.
