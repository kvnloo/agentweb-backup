## ENG-3779: Zoma's Google and YouTube tracking block no longer names an override it refuses (2026-12-26)

- The tracking check's block message (`googleAdsTrackingPreflight.ts`) is written for Emma. Zoma passes it through
  `trackingMessageForZoma`, which leaves out the advice only Emma can act on. Emma's message is unchanged.
