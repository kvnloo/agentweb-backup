## ENG-3541: The pre-push hook no longer tests all of main when an old branch merges main in (2026-12-22)

When a push takes in newer `main`, the hook now compares with `main` instead of the branch's old commit on GitHub. It tests everything the branch changes and skips the files only `main` changed. PR #4313 changes 3 files and had 1,337 suites selected.

Other pushes are checked as before. The full typecheck still runs on every push that has backend changes.
