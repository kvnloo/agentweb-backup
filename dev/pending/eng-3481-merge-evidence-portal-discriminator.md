## ENG-3481: merge-evidence.sh picks its draft discriminator per repo (2026-12-19)

`merge-evidence.sh` matched one global discriminator job, `Detect changed projects`, by exact name and failed closed when it was absent. The portal's `tests.yml` has no job by that name, so every `AgentWebPro/agentweb-customer-portal` PR returned `NO_EVIDENCE` unless the caller set `MERGE_EVIDENCE_DRAFT_JOB=static-checks`.

The default is now chosen by `default_draft_job` from `REPO`: `static-checks` for the portal, `Detect changed projects` for every other repo. An explicit `MERGE_EVIDENCE_DRAFT_JOB` still wins. `static-checks` qualifies because it is gated on `github.event.pull_request.draft == false` alone, with no `needs` and no path filter.

If the portal renames `static-checks`, or adds a path filter or a `needs` to it, the gate degrades to `NO_EVIDENCE` on every portal PR. Update the `case` arm in the same change. A new repo gets an arm only after its workflow has been read for a job with that same shape.

Not changed, and read from the code rather than run: `BACKEND_PATHS` still lists `.github/workflows/tests.yml` and `BACKEND_JOBS` still defaults to `Backend build`, so a portal PR that edits its own `tests.yml` would be asked for an agentweb job the portal does not have.
