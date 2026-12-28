## ENG-3934: a LinkedIn targeting search with text in a facet that is a fixed list (2026-12-28)

- `searchTargetingEntities` serves Zoma (`linkedin_ads_read` SEARCH_TARGETING_ENTITIES) and Emma (TARGETING SEARCH). LinkedIn has two finders: `typeahead` searches by text, `adTargetingFacet` lists. Which facet takes which is in the "Types of Finder" table of LinkedIn's Ad Targeting page.
- Before: for industries, job functions, seniorities and company sizes the text was dropped, and the whole list came back. Genders, age ranges, interface languages and years of experience went to `typeahead`, which LinkedIn's table does not give them.
- Now all eight are listed, and the text is applied to the names here, from the start of a word. When no name has it, the whole list comes back, as before.
- LinkedIn's table also gives industries `typeahead`. It is not used: we have no LinkedIn login of our own to try it with, and the list is known to work.
- Not tested on real LinkedIn.
