## ENG-3522: merge-evidence.sh returns FAIL when QA's newest verdict is Fail (2026-12-22)

- PR #4680 was merged five minutes after QA commented `QA: Fail` on its exact head. `merge-evidence.sh` read only check runs, so it said PASS.
- It now reads the PR's comments. If the newest `QA: Pass|Fail|Block` from someone with repo access is a Fail, the result is FAIL with a link. Only a newer QA verdict clears it; a push does not. A Block is named but does not stop the merge.
