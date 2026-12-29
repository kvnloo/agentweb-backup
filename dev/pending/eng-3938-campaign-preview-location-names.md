## ENG-3938: the preview of a new Google or YouTube campaign names its locations (2026-12-28)

The preview listed locations (and for YouTube also languages) by Google id only, so the person approving it could not see which Springfield would get the budget. `mcp/googleConstantNames.ts` reads the names from `geo_target_constant` and `language_constant`. An id Google doesn't return is refused before the preview; when the read fails, the preview shows the ids as before. The names are not part of the preview token.
