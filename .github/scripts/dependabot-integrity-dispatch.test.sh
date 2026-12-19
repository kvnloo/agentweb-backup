#!/usr/bin/env bash
#
# Tests for .github/scripts/dependabot-integrity-dispatch.sh (ENG-3485).
#
# Run with:  bash .github/scripts/dependabot-integrity-dispatch.test.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${SCRIPT_DIR}/dependabot-integrity-dispatch.sh"
WORKFLOWS="${SCRIPT_DIR}/../workflows"

TESTS_RUN=0
TESTS_FAILED=0
WORKDIR="$(mktemp -d)"
trap 'rm -rf "${WORKDIR}"' EXIT

mkdir -p "${WORKDIR}/bin"
cat >"${WORKDIR}/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "api" ]; then
  printf '%s\n' "$2" >"${MOCK_CALL}"
  if [ "$(cat "${MOCK_EXIT}" 2>/dev/null || echo 0)" != "0" ]; then
    echo "mock gh: simulated failure" >&2
    exit 1
  fi
  cat "${MOCK_PRS}"
  exit 0
fi
echo "mock gh: unhandled invocation: $*" >&2
exit 99
MOCK
chmod +x "${WORKDIR}/bin/gh"

HEAD="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
BRANCH="automation/dev-md-consolidate"

# pr <number> <head sha> <base> <author> [head ref] [head repo]
pr() {
  jq -n --argjson n "$1" --arg sha "$2" --arg base "$3" --arg author "$4" \
    --arg ref "${5:-${BRANCH}}" --arg repo "${6:-AgentWebPro/agentweb}" \
    '{number: $n, head: {sha: $sha, ref: $ref, repo: {full_name: $repo}}, base: {ref: $base}, user: {login: $author}}'
}

prs() { jq -s '.' >"${WORKDIR}/prs.json"; }

OUT=""
RC=0
run_script() {
  local ref="${1:-${BRANCH}}"
  OUT="$(PATH="${WORKDIR}/bin:${PATH}" MOCK_PRS="${WORKDIR}/prs.json" MOCK_EXIT="${WORKDIR}/exit" \
    MOCK_CALL="${WORKDIR}/call" REPO="AgentWebPro/agentweb" REF_NAME="${ref}" HEAD_SHA="${HEAD}" \
    bash "${SCRIPT}" 2>&1)"
  RC=$?
}

check() {
  local name="$1" want_rc="$2" want_text="$3"
  TESTS_RUN=$((TESTS_RUN + 1))
  if [ "${RC}" -eq "${want_rc}" ] && grep -qF -- "${want_text}" <<<"${OUT}"; then
    echo "ok   ${name}"
  else
    TESTS_FAILED=$((TESTS_FAILED + 1))
    echo "FAIL ${name}"
    echo "     wanted rc=${want_rc} and text '${want_text}'; got rc=${RC}:"
    printf '%s\n' "${OUT}" | sed 's/^/     /'
  fi
}

check_text() {
  local name="$1" file="$2" pattern="$3"
  TESTS_RUN=$((TESTS_RUN + 1))
  if grep -qE -- "${pattern}" "${file}"; then
    echo "ok   ${name}"
  else
    TESTS_FAILED=$((TESTS_FAILED + 1))
    echo "FAIL ${name} (no match for '${pattern}' in ${file})"
  fi
}

echo 0 >"${WORKDIR}/exit"

# The one case that passes.
pr 4622 "${HEAD}" main 'github-actions[bot]' | prs
run_script
check 'the consolidation PR at this commit, opened by github-actions[bot], passes' 0 'does not apply'

TESTS_RUN=$((TESTS_RUN + 1))
if grep -qF 'head=AgentWebPro:automation/dev-md-consolidate' "${WORKDIR}/call"; then
  echo 'ok   the PR list is asked for this repository'"'"'s own branch'
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  echo "FAIL the PR list is asked for this repository's own branch: $(cat "${WORKDIR}/call")"
fi

# The hole a dispatchable required check would open: a green result on a
# Dependabot branch without the real check running.
rm -f "${WORKDIR}/call"
run_script 'dependabot/github_actions/actions/checkout-8'
check 'a dispatch on a Dependabot branch fails' 1 'may be dispatched only on'
TESTS_RUN=$((TESTS_RUN + 1))
if [ ! -e "${WORKDIR}/call" ]; then
  echo 'ok   a wrong ref fails before any API call'
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  echo 'FAIL a wrong ref fails before any API call'
fi

run_script 'main'
check 'a dispatch on main fails' 1 'may be dispatched only on'

run_script 'automation/dev-md-consolidate-2'
check 'a branch that only starts with the consolidation name fails' 1 'may be dispatched only on'

pr 4622 "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" main 'github-actions[bot]' | prs
run_script
check 'a PR whose head is another commit fails' 1 "is not this run's commit"

pr 4622 "${HEAD}" main 'dependabot[bot]' | prs
run_script
check 'a Dependabot-authored PR on the branch fails' 1 "was opened by 'dependabot[bot]'"

pr 4622 "${HEAD}" main 'harshmoney123' | prs
run_script
check 'a human-opened PR on the branch fails' 1 "was opened by 'harshmoney123'"

pr 4622 "${HEAD}" release 'github-actions[bot]' | prs
run_script
check 'a PR that does not target main fails' 1 "targets 'release'"

: | prs
run_script
check 'no open PR on the branch fails' 1 'found 0'

{ pr 4622 "${HEAD}" main 'github-actions[bot]'; pr 4623 "${HEAD}" main 'github-actions[bot]'; } | prs
run_script
check 'two open PRs on the branch fail' 1 'found 2'

# A fork can name its branch the same. Its row must not count.
pr 4700 "${HEAD}" main 'github-actions[bot]' "${BRANCH}" 'someone/agentweb' | prs
run_script
check 'a same-named branch in another repository is not counted' 1 'found 0'

pr 4622 "${HEAD}" main 'github-actions[bot]' | prs
echo 1 >"${WORKDIR}/exit"
run_script
check 'an API failure fails closed' 1 'could not list open pull requests'
echo 0 >"${WORKDIR}/exit"

echo '{"message":"Not Found"}' >"${WORKDIR}/prs.json"
run_script
check 'an answer that is not a list fails closed' 1 'could not parse'

# The wiring, so the script cannot be made unreachable or the Dependabot path
# widened without a test noticing.
INTEGRITY="${WORKFLOWS}/dependabot-integrity-check.yml"
FRAGMENTS="${WORKFLOWS}/dev-md-fragments.yml"
check_text 'the Dependabot path still runs on pull_request_target' "${INTEGRITY}" '^  pull_request_target:'
check_text 'the check can be dispatched' "${INTEGRITY}" '^  workflow_dispatch:'
check_text 'the Dependabot author condition is still in the job' "${INTEGRITY}" "github.event.pull_request.user.login == 'dependabot\[bot\]'"
check_text 'the dispatch path runs this script' "${INTEGRITY}" 'bash \.github/scripts/dependabot-integrity-dispatch\.sh'
check_text 'the dispatch path checks out the default branch, not the dispatched ref' "${INTEGRITY}" 'github\.event\.repository\.default_branch'
check_text 'the consolidate job dispatches the check on its branch' "${FRAGMENTS}" 'gh workflow run dependabot-integrity-check\.yml .*--ref automation/dev-md-consolidate'

printf '\n%s checks run, %s failed\n' "${TESTS_RUN}" "${TESTS_FAILED}"
[ "${TESTS_FAILED}" -eq 0 ] || exit 1
