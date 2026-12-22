## ENG-3511: Google campaigns are created with their locations in one request (2026-12-22)

`googleAdsService.createCampaign` sent the campaign first and its locations second. When Google refused a
location, the campaign already existed but was reported as failed, and a retry made a duplicate. Both now go in
one all-or-nothing `googleAds:mutate`, so a refused location creates nothing. Zoma and Emma share this code.
