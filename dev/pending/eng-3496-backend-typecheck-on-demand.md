## ENG-3496: full backend typecheck runs on demand in GitHub Actions (2026-12-21)

`Backend build` skips test files and Jest does not typecheck, so a type error in a
test reaches main unseen. The full check needs about 6.5 GB, more than Atem usually
has free. Run it with `gh workflow run backend-typecheck.yml --ref <branch>`; the
job summary gives the commit, exit code, error count and memory. It is not a merge gate.
