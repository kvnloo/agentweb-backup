## ENG-3953: a Meta leads campaign can have ad sets for link clicks and landing page views (2026-12-28)

`META_OBJ_GOAL_MAP` in `utils/metaConstants.ts` allowed only `OFFSITE_CONVERSIONS` in a leads campaign. Meta accepted `LINK_CLICKS` and `LANDING_PAGE_VIEWS` there too (`validate_only`, own ad account, 2026-12-28). `LEAD_GENERATION` (instant lead forms) is still refused, because Zoma can't attach a form to an ad (ENG-3735). Emma creates ad sets through the same map, so the change is for her too.

Opslane found two older gaps on the same path, fixed here too. A caller could name another `campaign_objective` and get a goal the campaign can't take: the campaign's own objective now decides, and the caller's only counts when the table doesn't list the campaign's. An empty `destination_type` is treated like a missing one.
