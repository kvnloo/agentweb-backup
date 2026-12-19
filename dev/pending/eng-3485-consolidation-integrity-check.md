## ENG-3485: the dev.md consolidation PR was missing a required check (2026-12-19)

The consolidation PR is opened with the workflow's `GITHUB_TOKEN`. GitHub starts no `pull_request` or `pull_request_target` run for an event made by that token. ENG-3038 covered the `pull_request` half by dispatching the guard and Build on the branch. The `pull_request_target` half was left: `Dependabot Integrity Check` is a required check on `main`, it never reported on the consolidation PR, and the PR stayed `BLOCKED` until someone closed and reopened it (#4619, #4622) or pushed to it (#4611).

- `dependabot-integrity-check.yml` now also has `workflow_dispatch`, and the consolidate job dispatches it on `automation/dev-md-consolidate`.
- A dispatched run does not run the Dependabot check. It runs `.github/scripts/dependabot-integrity-dispatch.sh`, checked out from the default branch. That script passes only when the ref is the consolidation branch, exactly one open PR has that branch as head and `main` as base, the run's commit is that PR's head, and the PR was opened by `github-actions[bot]`. Everything else fails, so a dispatch on a Dependabot branch cannot produce a green result.
- A dispatched run reads the workflow file from the dispatched branch. Only the script comes from the default branch. This is the same limit the dispatched guard has had since ENG-3038.
- Branch protection is unchanged. The required context has no app pinned (`app_id: null`), which is why a check run from a dispatched workflow satisfies it.
- The `pull_request` runs that wait at `action_required` are not approved by anything here. They are not needed: the dispatched runs report the same check names on the same commit.
- Not proven until a consolidation PR opens after this merges. A fragment in this PR triggers one.
