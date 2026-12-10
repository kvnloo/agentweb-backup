## ENG-3318: Remy proactive CSM post-approval policy evaluator (2026-12-10)

Added pure `evaluateRemyCsmAction` (`backend/src/services/remyCsmActionPolicy.ts`). Fail-closed: non-pilot channels, missing config, tenant mismatch, or no post-approval grant require approval; destructive/billing/spend classes are always denied. Not wired into Remy yet (follow-up under ENG-3166).
