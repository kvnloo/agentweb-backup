## ENG-3782: a LinkedIn exclusion facet given twice lost its first values (2026-12-26)

`resolveTargetingCriteria` (`backend/src/services/linkedInAdsService.ts`) turns the flat `targeting_exclude` list into one map per facet. A second entry with the same facet replaced the first, while the Zoma preview showed both. The values are now merged. The raw `targeting_criteria` form with an `or` list had the same fault. `targeting_include` is different on purpose: each entry is its own condition and all must match, so a repeated facet there stays two conditions.
