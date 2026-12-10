## ENG-3317: Principal-policy tenant-binding validator (2026-12-10)

Pure `validateTenantBindings` in `backend/src/observability/tenantBindingValidator.ts` rejects missing/empty/wildcard client orgId/accountId and conflicting duplicate principals.
