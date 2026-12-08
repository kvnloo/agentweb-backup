## ENG-3256: classify LinkedIn "Unable to obtain activity for urn" as config (2026-12-07)

All five post-#4222 `tool-failure:linkedin_manage_post:bug` samples (Dev-AW-LoopEvents, 12-03..12-07) are one daily scheduled `list_comments` on `urn:li:share:7527955882241044480`, which LinkedIn can no longer resolve. None carry the ENG-3176 "Syntax exception in path variables" signature. A deleted/inaccessible post is a missing resource, so `classifyToolFailureType` now returns `config` for it (`backend/src/utils/toolFailureType.ts`). Historical rows are not backfilled.
