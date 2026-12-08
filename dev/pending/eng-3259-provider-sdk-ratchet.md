## ENG-3259: Direct-provider SDK import inventory + ratchet guard (2026-12-08)

Added `backend/src/config/directProviderSdkInventory.ts` (12 inventoried direct LLM SDK imports with owner/review date/removal condition) and a Jest ratchet that fails on any new non-inventoried provider SDK import or a stale entry. No runtime change. Child of ENG-1452.
