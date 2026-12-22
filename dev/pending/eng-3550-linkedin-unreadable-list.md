## ENG-3550: Zoma refuses to activate a LinkedIn campaign group when its campaigns can't be read (2026-12-22)

- An answer from LinkedIn without a campaign list was read as an empty list, so the spend limit was checked against 0.
- `fetchAllPages` in `linkedInAdsService.ts` now marks such a result `unreadable`, and the group ACTIVATE is refused with the existing "could not list" error. Other callers get the same elements as before.
