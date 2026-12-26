## ENG-3820: table names of 13 more files come from the shared `tableName()` (2026-12-26)

- `tablePrefix.test.ts` failed on main: 137 places worked out the `Dev-` prefix for themselves and it allows 125. Eleven newer files and two older ones now call `tableName()`, so 124 are left and the limit is 124. `dripSendPacing.ts` has the opposite rule and stays as it is (ENG-1760, criterion 2).
- `tableName()` now reads `NODE_ENV` on each call. `server.ts` loads `config/constants.ts` before `dotenv.config()` runs, so the `TABLE_PREFIX` constant misses a `NODE_ENV=development` that is only in `.env` and gives production names there. Use `tableName()` in new code, not `TABLE_PREFIX`.
- Production names are the same as before.
