## ENG-3316: Pure tenant-binding evaluator for principal-policy (2026-12-10)

Added `backend/src/observability/tenantBindingEvaluator.ts`: client principals may act only on their bound org/account; missing/blank/wildcard/cross-tenant fails closed; internal/admin defer to existing role capability. Pure, jest-covered, not yet wired.
