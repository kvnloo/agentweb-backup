## ENG-3826: LinkedIn Ads reads name ids that aren't in the ad account (2026-12-26)

- For an unknown campaign, campaign group or creative, `linkedin_ads_read` answered as for one with nothing in it. It now looks up the requested ids that have no row (at most 10 per kind) and names those LinkedIn answers 404 for in `<kind>_ids_not_in_account`.
- A lookup that fails otherwise never fails the read: reporting works on ad accounts LinkedIn hasn't enabled for the app, the lookups may not. Those ids are in `<kind>_ids_not_checked`.
- Same idea as ENG-3821 (Google, YouTube) and ENG-3822 (X).
