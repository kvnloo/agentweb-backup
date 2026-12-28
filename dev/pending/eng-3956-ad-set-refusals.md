## ENG-3956: two kinds of new Meta ad set are refused before the preview (2026-12-28)

Meta refuses a new ad set with `COST_CAP` that isn't billed by impressions (100/2446167). In a campaign with its own budget
and lowest cost bidding it also refuses another optimization goal than the one its ad sets use (100/1885760), even when all
of them are paused. Zoma now says so before the preview. The first rule is in `applyMetaAdSetCreateRules`, so Emma's create
has it too. The second reads the campaign's ad sets; if that list is missing, incomplete or mixed, the preview appears as before.
