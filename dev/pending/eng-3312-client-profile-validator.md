## ENG-3312: Client-scoped Hermes profile & API-key fallback validator (2026-12-10)

Pure `validateClientProfile` in `backend/src/observability/clientProfileValidator.ts` fails closed on missing/wildcard/multi-org scope, cross-client or shared-admin credential scopes, and missing API-key fallback provider (ENG-2850 pilot). No runtime wiring yet.
