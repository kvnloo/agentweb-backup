## ENG-3714: Meta answers for another day when asked for one that doesn't exist (2026-12-25)

- Meta's pixel stats and `activities` reads accept 2026-11-31 and answer from 2026-12-01, without an error (seen in production). `Date.parse` does the same with 2026-02-30. Check a day with `validDate` (`backend/src/mcp/zomaAdsReport.ts`) before it is parsed or sent.
- Don't mark a PR ready within seconds of a push. The draft run and the ready run then start together, and GitHub refused to merge #4903 ("base branch policy") although `merge-evidence.sh` passed.
