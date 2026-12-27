## ENG-3911: YouTube Ads reads look up every video (2026-12-27)

`readVideoAssets` stopped at the first 50 different videos of a campaign, so the ad list had empty fields for the rest and `DIAGNOSE` missed a disapproved one. It now reads them in groups of 50. One failed group fails the whole read.
