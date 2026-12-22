## ENG-3495: Manual workflow for the full backend typecheck (2026-12-21)

- `gh workflow run backend-typecheck.yml -f ref=<sha>` runs `npm run typecheck` (source and tests) on a GitHub runner and prints the commit it checked.
- It is not a PR gate. ENG-1463 took the full check out of PR CI and that stands; the only PR trigger is a change to the workflow file itself.
- Why: the check needs about 6.5 GB, the swarm box rarely has that free, and ENG-3362 and ENG-3382 were waiting on it alone.
