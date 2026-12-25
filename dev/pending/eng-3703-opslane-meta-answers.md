## ENG-3703: Opslane's tester can make Meta send a broken, late or dropped answer (2026-12-25)

- Opslane's fake Meta kept sending its normal list when a test wanted a broken answer, so correct Zoma PRs failed (runs 3421 to 3598, ENG-3549). `.opslane/meta-answers.cjs` can now replace Meta's answer inside the test app, from rules in `/tmp/meta-answers.json`. `opslane.yml` tells the tester how. Production does not load this file.
- Opslane starts the app with its own saved copies of `.opslane/` files (runs 3482 and 3603), so `test-env/Dockerfile.backend` puts this one at the top of the built `dist/server.js` instead. The app log line "[opslane] Meta answers can be replaced" shows that it is loaded.
