## ENG-3967: a new X line item without a start can't end in the past (2026-12-28)

- `x_ads_write` LINE_ITEM CREATE: without `start_time` Zoma sends the current time as the start, so an `end_time` that is now or earlier is refused before the preview, and at the confirm, with the existing "end_time must be after start_time." (`xAdsToolkitWrites.ts`).
