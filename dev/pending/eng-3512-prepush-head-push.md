## ENG-3512: the pre-push hook checks `git push origin HEAD` (2026-12-22)

Git gives the hook the source ref as typed, so `git push origin HEAD` and pushes by commit SHA did not look
like branch pushes. `parsePushLine` dropped them and the hook exited 0 with no output. It now decides by the
remote ref: any push to a branch is checked, and tag pushes and deletes are still skipped.
