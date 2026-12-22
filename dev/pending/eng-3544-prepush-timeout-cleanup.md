## ENG-3544: the pre-push hook stops everything it started when a check times out (2026-12-22)

After the 240 s budget the hook stopped only `npx`; the TypeScript process below it kept running with up to 3 GB, so the
next push ran out of memory too. Each check now runs in its own process group and the whole group is stopped. Pushes on
one machine also take turns for the typecheck, and waiting does not use up the budget.
