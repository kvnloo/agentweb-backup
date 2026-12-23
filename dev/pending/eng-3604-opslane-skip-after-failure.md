## ENG-3604: A commit Opslane skipped no longer hides its earlier failure (2026-12-23)

`merge-evidence.sh` ignored an Opslane run that never happened ("Opslane didn't verify this commit"), so a PR it had failed could pass after one more push (#4768). The gate now looks back through the PR's commits for Opslane's last pass or failure. A failure stops the merge until Opslane passes a newer commit or a human adds `opslane:merge-anyway`.
