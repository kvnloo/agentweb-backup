## ENG-3221: Second consecutive drain-ceiling kill of a scheduled chat stays silent (2026-12-09)

Zero-output scheduled runs killed by the deploy drain ceiling now get two silent requeues (was one) before an oncall issue is filed; filed issues carry `Failure Cause: drain-ceiling shutdown, N consecutive`.
