## ENG-2747: Zoma on Databricks makes changes that cannot raise spend (stage 1) (2026-12-17)

- **Decision:** Harsha, 2026-12-16: Databricks gets writes in two stages. Stage 1 (this change) opens writes that cannot raise spend. Stage 2 puts spend-raising writes behind a server-enforced human approval link.
- **Gate:** `isDatabricksStage1Write` in `backend/src/mcp/zomaDatabricksReadOnly.ts` decides from the arguments alone, before any upstream call, deny-by-default. It allows `meta_ads_write`, `google_ads_write`, `x_ads_write`, `linkedin_ads_write`, `zoma_audiences_write` and `zoma_prepare_upload`, except:
  - turning anything on (`isZomaPublishWrite`, plus Meta `status` ACTIVE and Google `status` ENABLED in any case);
  - any UPDATE key matching budget / bid / cost / spend / amount / micro / cap / start_time / end_time / schedule. A cut cannot be told from a raise without reading the current value, so budget cuts wait for stage 2 too;
  - removals (Google REMOVE, audience DELETE, Meta ARCHIVE / DELETE) and every other tool: deletes, boost, experiments, catalogs, pixel connections, YouTube writes, support tickets, the legacy `call_meta_marketing_api` writes.
- **Creates keep their budgets.** Every create on the guarded paths is PAUSED (Meta, Google, X; Meta COPY forces `status_option=PAUSED`) or DRAFT (LinkedIn), so nothing spends until a separate activation, which Databricks cannot make.
- **zoma_status:** a Databricks caller gets `databricks: true`. Its `writes_enabled` ignores the payment method: stage-1 writes never go live, and only going live is billed (`zomaBilling.ts`). It gets no checkout link and no plan section. The Meta "reconnect for changes" and missing-Page steps now apply to Databricks too.
- **Wording:** the MCP instructions, next steps and the gate's refusal name what works from Databricks and what does not yet. The listing's "read-only by design" text must change when this ships.
