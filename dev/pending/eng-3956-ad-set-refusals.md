## ENG-3956: four kinds of new Meta ad set are refused before the preview (2026-12-28)

Meta refuses these new ad sets, and Zoma showed a preview for each: `COST_CAP` not billed by impressions (100/2446167); in a
campaign with its own budget and lowest cost bidding, another optimization goal than its ad sets use, even when all of them are
paused (100/1885760); `OFFSITE_CONVERSIONS` without a `promoted_object` (100/1815430); a daily budget, on the ad set or on its
campaign, for less than 24 hours from now or from a later start (100/1487793). Zoma now says so before the preview.
Zoma checks the 24 hours only when the times have an offset: Meta reads the others in the ad account's time zone, so Meta decides.
The goal rule is Zoma's only, because it reads the campaign's ad sets; if that list is missing, incomplete or mixed, the preview
appears as before. The other three are in `applyMetaAdSetCreateRules`, so Emma's create has them too.
