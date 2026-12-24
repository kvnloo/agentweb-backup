## ENG-3627: an Opslane run that ran out of time no longer fails the merge gate (2026-12-23)

- `merge-evidence.sh` treats Opslane's `neutral` "Opslane didn't finish verifying this commit" as no verdict, like the five other wordings. It counts as "not tested", so an earlier Opslane failure on the PR still stops the merge (ENG-3604).
