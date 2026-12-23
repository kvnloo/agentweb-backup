## ENG-3607: A pixel list that can't be read is a failed read, not a missing pixel (2026-12-23)

- The pixel reads in `backend/src/mcp/metaToolkitSignals.ts` first look for the pixel in the ad account's list. An answer without a list gave "That pixel is not in the selected ad account." It now gives the existing failed-read result. When Meta's answer carries an error, its message and code are passed on, so a temporary error says to try again shortly.
