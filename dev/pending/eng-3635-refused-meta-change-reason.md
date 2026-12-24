## ENG-3635: a Meta change that Meta refuses is recorded with a reason (2026-12-24)

The Zoma change tools for Meta answered a refusal with a message only, so the `mcp_tool_failed` row had no reason. `metaFailureReason` (`backend/src/utils/metaErrorDetail.ts`) now adds a short code (`auth`, `rate_limit`, or Meta's own number such as `meta_100`) and Meta's HTTP status to campaign, ad set, ad, creative, archive, delete, copy, audience, catalog, feed, event source and A/B test refusals. A refused boost is not included (ENG-3530).
