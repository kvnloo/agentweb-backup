## ENG-679: a draft run no longer satisfies the required check (2026-12-23)

- GitHub counts a skipped required check as passed. A draft run skipped `Detect changed projects`, so a PR just marked ready could merge before its real run started.
- On a draft, the job now reports as `Detect changed projects (draft)`. The required check stays missing until the ready run executes it.
