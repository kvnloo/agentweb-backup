## ENG-2840: the app checker's seed could not write to its local database (2026-12-07)

From 2026-12-04 Opslane reported `base didn't boot: seed: seed failed (exit 1)`. Run locally, the seed's sign-up answers
500 with `Protocol "http:" not supported. Expected "https:"`.

- `services/db.ts` gives the AWS SDK v2 global config a keep-alive **https** agent (`utils/awsHttpOptions.ts`, ENG-749). Only
  `DYNAMODB_LOCAL_ENDPOINT` turns it off (ENG-2598). The checker sets `DYNAMODB_ENDPOINT`.
- `.opslane/aws-local.cjs` now gives DynamoDB clients an http agent when the endpoint is plain http. It runs only in the
  checker; production does not load it.
- The same happens on the commit before the first failing runs, so no application change is shown to have started it.
  What differed on the checker's side before 2026-12-04 is not known.
