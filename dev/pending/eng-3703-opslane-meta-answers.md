## ENG-3703: Opslane's tester can make Meta send a broken, late or dropped answer (2026-12-25)

- Opslane's fake Meta kept sending its normal list when a test wanted a broken answer, so correct Zoma PRs failed (runs 3421 to 3598, ENG-3549). `.opslane/aws-local.cjs` can now replace Meta's answer inside the test app, from rules in `/tmp/meta-answers.json`. `opslane.yml` tells the tester how. Production does not load this file.
- Not proven: that Opslane loads this version. A PR's own copy of the file is not used (run 3482, ENG-3585); whether `main`'s copy is, nobody has checked. The app log line "[opslane] Meta answers can be replaced" in the next Opslane run answers it.
