## ENG-3386: the Enigma team list moved out of the environment (2026-12-14)

- Production's environment variables were at 3,990 of 4,096 bytes; `ENIGMA_ENRICHMENT_USER_ALLOWLIST` alone was 236.
- The list is now `PRODUCTION_ALLOWLIST` in `enigmaCardRevenueEnrichment.ts`, used only when `NODE_ENV=production` and the variable is unset. Same accounts.
- The variable still wins if set; an empty value still means nobody. Rollback: `ENIGMA_ENRICHMENT_ENABLED="false"`.
