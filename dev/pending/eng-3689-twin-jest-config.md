## ENG-3689: the twin suites have their own Jest config (2026-12-27)

`npm run test:twins` now uses `backend/jest.twins.config.js`: the default config
without the `@slack/web-api` stand-in, which throws on every call. With it the
Slack twin suite could not pass from 2026-08-06 on. A stand-in added to
`jest.config.js` for a service that has a twin suite must be left out of the
twin config too; `twinsJestConfig.test.ts` checks this for Slack and Stripe.

`npm run test:twins:setup` needs the twin's name (`-- slack` or `-- stripe`),
because the free Arga plan allows one twin per run.

Checked against a small local stand-in for the twin, not against Arga.
