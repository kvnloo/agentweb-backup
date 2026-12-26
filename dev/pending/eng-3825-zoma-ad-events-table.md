## ENG-3825: AW-ZomaAdEvents is defined in create-tables.ts (2026-12-26)

- `createTablesDrift.test.ts` failed 3 of 12 tests on main because this table, added in #4781, was missing from `scripts/create-tables.ts`.
- The definition matches the production table: key `pk`, index `queue-nextAttemptAt-index`, billing on demand, TTL on `ttl`.
- Only a fresh environment is affected. An existing table is left as it is.
