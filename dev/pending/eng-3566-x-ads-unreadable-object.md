## ENG-3566: An X Ads change doesn't say "was not found" when X's answer has no data (2026-12-22)

Before an X Ads change, Zoma reads the campaign, line item or media item. An answer without that object is now a failed
read (`xAdsObject` in `backend/src/services/xAdsClient.ts`), as lists already were since ENG-3555. "Not found" is only said
for a 404 or a deleted object. After a change was sent, such an answer makes the result UNCONFIRMED instead of MISMATCH.
