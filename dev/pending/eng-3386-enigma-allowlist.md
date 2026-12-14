## ENG-3386: the Enigma team list moved out of the environment (2026-12-14)

- Production's environment variables were at 3,990 of 4,096 bytes; `ENIGMA_ENRICHMENT_USER_ALLOWLIST` alone was 236.
- The list is now `ENIGMA_TEAM_ACCOUNT_IDS` in `enigmaCardRevenueEnrichment.ts`, used when the variable is unset and `NODE_ENV` is production (prod) or development (staging, and a local run that switches Enigma on). Same accounts.
- The variable still wins if set; an empty value still means nobody. Rollback: `ENIGMA_ENRICHMENT_ENABLED="false"`.
