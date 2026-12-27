## ENG-3899: Zoma refuses LinkedIn targeting facets that don't go together (2026-12-27)

LinkedIn doesn't take job titles together with seniorities or job functions in a campaign's include targeting, nor employers together with industries or company sizes. Zoma's `CAMPAIGN CREATE` now refuses these pairs before the preview and names both facets (`facetsNotTakenTogether` in `services/linkedInTargetingFacets.ts`). Audience estimates and Emma's own LinkedIn tool still send them.
