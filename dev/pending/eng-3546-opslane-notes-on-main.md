## ENG-3546: Opslane tester notes for Zoma go in on main (2026-12-22)

- Opslane's setup PR (#3294) says it reads `opslane.yml` from the base branch, so a tester note that is only in a PR may not reach the tester. Merge the note to `main` first, then take `main` into the PR.
- Added the notes from #4713 (check what the Meta stand-in returns before testing an answer without a list) and #4695 (which `zoma_ads_report` field shows that the campaign read was made).
