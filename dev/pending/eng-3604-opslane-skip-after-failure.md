## ENG-3604: A commit Opslane skipped no longer hides its earlier failure (2026-12-23)

- `merge-evidence.sh` ignored an Opslane run that never happened ("Opslane didn't verify this commit"), so a PR it had failed could pass after one more push (#4768). The gate now also reads Opslane's last comment on the PR. A failure there stops the merge until Opslane passes a newer commit or a human adds `opslane:merge-anyway`.
- Opslane rewrites its check on older commits to neutral "Superseded" after a push, so an old failure can't be found in the checks. Only the comment keeps it.
