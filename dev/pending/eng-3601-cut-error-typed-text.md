## ENG-3601: Diagnostics hides typed text that a stored error message was cut inside (2026-12-23)

The recorder cuts an error message at 300 characters. For rows saved before ENG-3533, that cut can fall inside text the agent typed. The admin page then removed only the last word, so a typed phrase kept its first words. `maskText` in `backend/src/utils/browserTypedValues.ts` now takes `isCut` and hides the longest ending that is the start of a typed value. A cut message that ends in something else keeps its last word, which was removed before. No stored row changes.
