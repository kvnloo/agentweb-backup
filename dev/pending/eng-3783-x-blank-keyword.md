## ENG-3783: a blank or repeated X targeting keyword passed the check (2026-12-26)

`x_ads_write` LINE_ITEM CREATE (`backend/src/mcp/xAdsToolkitWrites.ts`) checked keywords and removed duplicates before trimming them, so `"  "` went to X as an empty keyword and `"shoes"` plus `" shoes "` as two. Targeting is one batch after the line item is created, so one refused keyword can leave the line item without any targeting. Keywords are now trimmed first. How X answers such a batch was not tried.
