#!/usr/bin/env bash
#
# The `workflow_dispatch` path of the Dependabot Integrity Check (ENG-3485).
#
# `Dependabot Integrity Check` is a required check on `main`, produced by a
# `pull_request_target` job. The dev.md consolidation PR is opened with the
# workflow's GITHUB_TOKEN, and GitHub starts no `pull_request_target` run for
# an event made by that token, so the required check never reported on that
# PR and it could not merge without a human closing and reopening it.
#
# `workflow_dispatch` is an event that token may start, so the consolidate job
# dispatches the check on its branch (the ENG-3038 pattern). On every other
# pull request the job is skipped unless the author is Dependabot. This script
# reaches the same "does not apply" answer for the consolidation PR, but only
# after proving that the run is judging that PR and nothing else.
#
# It passes only when ALL of these hold, and fails closed otherwise:
#   - the dispatched ref is exactly automation/dev-md-consolidate;
#   - exactly one open pull request has that branch of this repository as its
#     head and `main` as its base;
#   - this run's commit is that pull request's head, so the result cannot land
#     on a commit it did not judge;
#   - the pull request was opened by github-actions[bot].
#
# A dispatch on any other branch fails. That matters: a passing result here
# would otherwise be a way to put a green `Dependabot Integrity Check` on a
# Dependabot branch without the real check running.
#
# What the diff may contain is not judged here. `dev.md fragment guard` does
# that (dev.md plus removed fragments only) and is dispatched alongside.
#
# Environment:
#   REPO        owner/repo
#   REF_NAME    the dispatched branch name (github.ref_name)
#   HEAD_SHA    the commit this run is attached to (github.sha)
#   GH_TOKEN    token for `gh api` (pull-requests: read)
#
# Exit status: 0 only on the case above. 1 on anything else, including an API
# failure or an unparseable answer.

set -euo pipefail

CONSOLIDATE_BRANCH="automation/dev-md-consolidate"
CONSOLIDATE_BASE="main"
CONSOLIDATE_AUTHOR="github-actions[bot]"

fail() {
  echo "::error::DEPENDABOT_INTEGRITY_CHECK_FAILED: $*" >&2
  echo "[dependabot-integrity-dispatch] DEPENDABOT_INTEGRITY_CHECK_FAILED: $*" >&2
  exit 1
}

require_env() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    fail "required environment variable ${name} is empty or unset."
  fi
}

main() {
  require_env REPO
  require_env REF_NAME
  require_env HEAD_SHA

  if [ "${REF_NAME}" != "${CONSOLIDATE_BRANCH}" ]; then
    fail "dispatched on '${REF_NAME}'. This check may be dispatched only on ${CONSOLIDATE_BRANCH}; every other pull request gets it from pull_request_target."
  fi

  if ! command -v gh >/dev/null 2>&1; then
    fail "the gh CLI is not on PATH."
  fi

  local owner="${REPO%%/*}" prs_json
  if ! prs_json="$(gh api "repos/${REPO}/pulls?state=open&head=${owner}:${CONSOLIDATE_BRANCH}&per_page=100" 2>&1)"; then
    fail "could not list open pull requests on ${CONSOLIDATE_BRANCH}: ${prs_json}"
  fi

  # Filter again locally: the answer is trusted only for rows whose head is
  # this repository's own branch, whatever the query returned.
  local rows count
  if ! rows="$(printf '%s' "${prs_json}" | jq -r --arg repo "${REPO}" --arg branch "${CONSOLIDATE_BRANCH}" '
      if type != "array" then error("not an array") else . end
      | map(select(.head.ref == $branch and .head.repo.full_name == $repo))
      | .[] | [(.number | tostring), .head.sha, .base.ref, .user.login] | @tsv' 2>/dev/null)"; then
    fail "could not parse the pull request list for ${CONSOLIDATE_BRANCH}."
  fi

  count="$(printf '%s' "${rows}" | grep -c . || true)"
  if [ "${count}" -ne 1 ]; then
    fail "expected exactly one open pull request on ${CONSOLIDATE_BRANCH}, found ${count}."
  fi

  local number pr_head base_ref author
  IFS=$'\t' read -r number pr_head base_ref author <<<"${rows}"

  if [ "${pr_head}" != "${HEAD_SHA}" ]; then
    fail "#${number} head ${pr_head} is not this run's commit ${HEAD_SHA}."
  fi
  if [ "${base_ref}" != "${CONSOLIDATE_BASE}" ]; then
    fail "#${number} targets '${base_ref}', not ${CONSOLIDATE_BASE}."
  fi
  if [ "${author}" != "${CONSOLIDATE_AUTHOR}" ]; then
    fail "#${number} was opened by '${author}', not ${CONSOLIDATE_AUTHOR}. Only the workflow's own consolidation pull request is judged here."
  fi

  echo "[dependabot-integrity-dispatch] ${REPO}#${number} at ${HEAD_SHA}: opened by ${CONSOLIDATE_AUTHOR} on ${CONSOLIDATE_BRANCH}, not a Dependabot pull request. The Dependabot check does not apply; the dev.md fragment guard judges its diff."
}

main "$@"
