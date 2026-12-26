#!/usr/bin/env bash
#
# Tests for .github/scripts/merge-evidence.sh (ENG-757).
#
# `gh` is replaced with a scripted mock on PATH, so every branch of the gate
# runs for real without touching GitHub. Run with:
#
#   bash .github/scripts/merge-evidence.test.sh
#
# Every fixture below is a trimmed copy of a real payload captured from this
# repo on 2026-07-31:
#   - the draft-run fixture is agentweb#2231 at 4b933aee (six of seven jobs
#     `skipped`, `Detect changed projects` the only one that ran)
#   - the healthy fixture is agentweb#2235 at 573238f1 (`Detect changed
#     Review` success, `CI script tests` skipped by path filter)
#
# The final case is a regression proof: it runs the *previous* procedure
# (`gh pr checks`, whose exit code agents branched on) against the draft-run
# fixture and asserts it exited 0. That is the false green this change removes.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATE_SCRIPT="${SCRIPT_DIR}/merge-evidence.sh"

TESTS_RUN=0
TESTS_FAILED=0
WORKDIR="$(mktemp -d)"
trap 'rm -rf "${WORKDIR}"' EXIT

HEAD='4b933aeec6d204c9a452f9e5bdbf5a196a1cf375'

# ---------------------------------------------------------------------------
# Mock gh
# ---------------------------------------------------------------------------
#
# Fixtures live in $MERGE_EVIDENCE_MOCK_DIR:
#   pr_view.json     body for `gh pr view --json ...`
#   pr_view_exit     optional exit code for that call (default 0)
#   checkruns.json     body for `gh api .../check-runs`
#   checkruns_exit     optional exit code for that call (default 0)
#   workflowruns.json  body for `gh api .../actions/runs?head_sha=`
#   workflowruns_exit  optional exit code for that call (default 0)
#   pr_checks.txt    stdout for `gh pr checks` (regression case only)
#   pr_checks_exit   exit code for `gh pr checks` (regression case only)

install_mock_gh() {
  mkdir -p "${WORKDIR}/bin"
  cat >"${WORKDIR}/bin/gh" <<'MOCK'
#!/usr/bin/env bash
MOCK_DIR="${MERGE_EVIDENCE_MOCK_DIR:?MERGE_EVIDENCE_MOCK_DIR must be set}"

sub="${1:-}"
sub2="${2:-}"

emit_file() {
  # $1 = fixture name, $2 = exit-code fixture name, $3 = fallback body
  code=0
  [ -f "${MOCK_DIR}/$2" ] && code=$(cat "${MOCK_DIR}/$2")
  if [ "$code" != "0" ]; then
    printf 'mock gh: simulated API failure\n' >&2
    exit "$code"
  fi
  cat "${MOCK_DIR}/$1" 2>/dev/null || printf '%s' "$3"
}

if [ "$sub" = "pr" ] && [ "$sub2" = "view" ]; then
  emit_file pr_view.json pr_view_exit '{}'
  exit 0
fi

if [ "$sub" = "pr" ] && [ "$sub2" = "checks" ]; then
  code=0
  [ -f "${MOCK_DIR}/pr_checks_exit" ] && code=$(cat "${MOCK_DIR}/pr_checks_exit")
  cat "${MOCK_DIR}/pr_checks.txt" 2>/dev/null
  exit "$code"
fi

# ENG-837: the deploy history of the base branch. The default is one good
# deploy of the newest commit, so no other case has to know about it.
if [ "$sub" = "run" ] && [ "$sub2" = "list" ]; then
  printf '%s\n' "$*" >"${MOCK_DIR}/runlist_args"
  emit_file runlist.json runlist_exit '[{"databaseId":1,"status":"completed","conclusion":"success","url":"https://example.test/runs/1","headSha":"c1"}]'
  exit 0
fi

if [ "$sub" = "api" ]; then
  # Dispatch on the endpoint: the gate reads workflow runs (to learn which
  # suites are superseded) and check-runs (the evidence itself).
  case "${sub2}" in
    *actions/runs*)
      emit_file workflowruns.json workflowruns_exit '{"total_count":0,"workflow_runs":[]}'
      ;;
    *pulls/*/files*)
      # ENG-915: the diff decides whether the backend suite was required here.
      # `--jq '.[].filename'` is applied by real gh, so the mock emits the
      # already-projected filename list the script consumes.
      #
      # The default is deliberately a NON-backend path. Every case written
      # before ENG-915 asserts on the draft/path-filter/supersession logic and
      # says nothing about the backend suite; defaulting to a backend file
      # would silently add "and the backend jobs must be green" to all of them,
      # so those fixtures would start failing for a reason they do not test.
      # Cases that mean to exercise the new rule set files.txt explicitly.
      emit_file files.txt files_exit 'partner-portal/src/App.tsx'
      ;;
    *issues/*/comments*)
      emit_file comments.json comments_exit '[]'
      ;;
    *'/commits?sha='*)
      emit_file trunk_commits trunk_commits_exit 'c1'
      ;;
    *compare/*)
      # ENG-1003: what the base branch gained since this PR diverged. Emitted
      # as raw JSON, not a projected list, because the gate reads two things
      # from it — the file list AND `ahead_by` — and a single `--jq` could only
      # project one of them.
      #
      # The default is an EMPTY file list, which the gate reads as "the base
      # moved but changed nothing this PR touches". Cases that mean to exercise
      # the overlap rule set compare.json explicitly. This default is only ever
      # consulted when mergeStateStatus is BEHIND, and every fixture written
      # before ENG-1003 is CLEAN, so it cannot alter their verdicts.
      emit_file compare.json compare_exit '{"ahead_by":0,"files":[]}'
      ;;
    *)
      emit_file checkruns.json checkruns_exit '{"total_count":0,"check_runs":[]}'
      ;;
  esac
  exit 0
fi

printf 'mock gh: unexpected invocation: %s\n' "$*" >&2
exit 64
MOCK
  chmod +x "${WORKDIR}/bin/gh"
  PATH="${WORKDIR}/bin:${PATH}"
  export PATH
}

# ---------------------------------------------------------------------------
# Fixture builders
# ---------------------------------------------------------------------------

new_fixture_dir() {
  mktemp -d "${WORKDIR}/fixture.XXXXXX"
}

# pr_view <dir> <mergeable> [isDraft] [state] [headSha] [mergeStateStatus] [baseRefName]
#
# The two trailing parameters are ENG-1003's and default to today's behaviour
# (CLEAN against main), so every fixture written before it keeps its verdict.
pr_view() {
  local dir="$1" mergeable="$2" draft="${3:-false}" state="${4:-OPEN}" sha="${5:-${HEAD}}"
  local merge_state="${6:-CLEAN}" base_ref="${7:-main}"
  cat >"${dir}/pr_view.json" <<EOF
{"number":2231,"state":"${state}","isDraft":${draft},"mergeable":"${mergeable}",
 "mergeStateStatus":"${merge_state}","headRefOid":"${sha}","baseRefName":"${base_ref}"}
EOF
}

# base_compare <dir> <ahead_by> <newline-separated paths the base gained>
# The `repos/{repo}/compare/{head}...{base}` body: `.files` is the diff from the
# merge base to the base branch head, i.e. exactly what landed on main while
# this PR was open (ENG-1003).
base_compare() {
  local dir="$1" ahead="$2" files="$3" json
  json="$(printf '%s\n' "${files}" | jq -R '{filename: .}' | jq -s \
    --argjson ahead "${ahead}" '{ahead_by: $ahead, files: [.[] | select(.filename != "")]}')"
  printf '%s\n' "${json}" >"${dir}/compare.json"
}

# checkruns <dir> <json array of {name,status,conclusion}>
checkruns() {
  local dir="$1" runs="$2" total
  total="$(printf '%s' "${runs}" | jq 'length')"
  printf '{"total_count":%s,"check_runs":%s}\n' "${total}" "${runs}" >"${dir}/checkruns.json"
}

# changed_files <dir> <newline-separated paths>
# The projection real `gh api --jq '.[].filename'` would emit for
# `pulls/{n}/files`. ENG-915 reads it to decide whether the backend suite was
# required at this head.
changed_files() {
  local dir="$1" files="$2"
  printf '%s\n' "${files}" >"${dir}/files.txt"
}

# workflowruns <dir> <json array of {id,workflow_id,run_number,conclusion,check_suite_id}>
# Supersession is proven from this endpoint, never guessed from suite ordering.
workflowruns() {
  local dir="$1" runs="$2" total
  total="$(printf '%s' "${runs}" | jq 'length')"
  printf '{"total_count":%s,"workflow_runs":%s}\n' "${total}" "${runs}" >"${dir}/workflowruns.json"
}

# The real agentweb#2231 draft run: everything draft-gated skipped, the two
# path-gated jobs skipped too, only Detect changed projects executed.
DRAFT_RUN_RUNS='[
  {"name":"Detect changed projects","status":"completed","conclusion":"skipped"},
  {"name":"Partner portal tests","status":"completed","conclusion":"skipped"},
  {"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"skipped"},
  {"name":"CI script tests","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'

# The real agentweb#2235 ready run, with the in-progress jobs landed green.
HEALTHY_RUNS='[
  {"name":"CI script tests","status":"completed","conclusion":"skipped"},
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Partner portal tests","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success"},
  {"name":"CodeRabbit","status":"completed","conclusion":"success"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'

# ---------------------------------------------------------------------------
# Harness
# ---------------------------------------------------------------------------

LAST_EXIT=0
LAST_OUTPUT=''

run_gate() {
  local dir="$1"
  LAST_OUTPUT="$(MERGE_EVIDENCE_MOCK_DIR="${dir}" \
    REPO='AgentWebPro/agentweb' \
    PR_NUMBER='2231' \
    GH_TOKEN='mock' \
    MERGE_EVIDENCE_BACKEND_JOBS=$'Backend tests (agentMode)\nBackend tests (all other + coverage)' \
    bash "${GATE_SCRIPT}" 2>&1)"
  LAST_EXIT=$?
}

check() {
  local desc="$1" expected_exit="$2" expected_substr="$3"
  TESTS_RUN=$((TESTS_RUN + 1))
  if [ "${LAST_EXIT}" != "${expected_exit}" ]; then
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf 'FAIL  %s\n      expected exit %s, got %s\n      output: %s\n' \
      "${desc}" "${expected_exit}" "${LAST_EXIT}" "${LAST_OUTPUT}"
    return
  fi
  # ENG-1277: here-string, not a pipe — avoids a SIGPIPE-under-pipefail race
  # if grep exits early on a match (see trunk-deploy-state.test.sh's fix).
  if [ -n "${expected_substr}" ] && ! grep -qF "${expected_substr}" <<<"${LAST_OUTPUT}"; then
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf 'FAIL  %s\n      expected output to contain: %s\n      output: %s\n' \
      "${desc}" "${expected_substr}" "${LAST_OUTPUT}"
    return
  fi
  printf 'ok    %s\n' "${desc}"
}

install_mock_gh

# ---------------------------------------------------------------------------
# AC1 — a conflicted PR cannot present as passing
# ---------------------------------------------------------------------------

# The incident shape: the base moved, so the merge ref cannot be built. Note the
# head SHA is UNCHANGED and the check-runs at it are the green-looking draft run,
# which is exactly why binding evidence to the head SHA alone does not save us.
d="$(new_fixture_dir)"
pr_view "${d}" 'CONFLICTING'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'AC1: conflicted PR is NO_EVIDENCE, never green' 3 'NO_EVIDENCE'

d="$(new_fixture_dir)"
pr_view "${d}" 'CONFLICTING'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC1: conflicted PR is NO_EVIDENCE even with a fully green run at head' 3 'merge ref'

d="$(new_fixture_dir)"
pr_view "${d}" 'UNKNOWN'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC1: mergeability still computing is PENDING, never green' 2 'PENDING'

# ---------------------------------------------------------------------------
# AC3 — a draft-time run where all jobs skipped never satisfies the gate
# ---------------------------------------------------------------------------

# This is the ENG-757 case in its purest form: PR is ready, mergeable, and the
# only run at its head is the stale draft run in which nothing that matters ran.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'AC3: ready PR carrying only a draft-time all-skipped run is NO_EVIDENCE' 3 'NO_EVIDENCE'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'AC3: the reason names the draft-gated discriminator' 3 'Detect changed projects'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' 'true'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'AC3: an actually-draft PR is NO_EVIDENCE' 3 'draft'

# The ready-flip window, observed live on agentweb#2236 right after its own
# ready-flip: the new run's early jobs are in flight while the draft run's
# `skipped` entries are still the latest for every job it has not reached. The
# honest verdict is PENDING — but it must NEVER become a pass, which is what the
# second case here pins.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped"},
  {"name":"EB resource/instance config conflict","status":"in_progress","conclusion":null}
]'
run_gate "${d}"
check 'ready-flip window: a real run executing makes it PENDING, not NO_EVIDENCE' 2 'PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'ready-flip window: with nothing executing it is still NO_EVIDENCE' 3 'NO_EVIDENCE'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"in_progress","conclusion":null}
]'
run_gate "${d}"
check 'discriminator absent but a run executing is PENDING, not NO_EVIDENCE' 2 'PENDING'

# ---------------------------------------------------------------------------
# AC4 — "no check has ever run against this head" is distinguishable from green
# ---------------------------------------------------------------------------

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[]'
run_gate "${d}"
check 'AC4: zero check-runs at head is NO_EVIDENCE, not green' 3 'no check has ever run'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC4: a real green run prints PASS, a distinct verdict token' 0 'VERDICT: PASS'

# The discriminator is matched by exact name. If the job is renamed the gate
# must fail closed rather than silently lose its ability to spot a draft run.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"CodeRabbit","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'AC4: discriminator job absent is NO_EVIDENCE (fails closed on rename)' 3 'NO_EVIDENCE'

# ---------------------------------------------------------------------------
# AC5 — legitimate path-filter skips remain acceptable, and are named
# ---------------------------------------------------------------------------

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC5: path-filter skips do not block a pass' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC5: the pass explicitly names the path-filter-skipped jobs' 0 'CI script tests'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC5: the pass distinguishes skipped-by-path from executed' 0 'skipped by path filter'

# ---------------------------------------------------------------------------
# AC2 — recovery is automatic once the conflict clears and a real run lands
# ---------------------------------------------------------------------------

# Same script, same PR, no flags, no cached state: only the live payload differs.
d="$(new_fixture_dir)"
pr_view "${d}" 'CONFLICTING'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
run_gate "${d}"
check 'AC2: before — conflicted and blind' 3 'NO_EVIDENCE'

pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'AC2: after — conflict resolved and a real run landed, no intervention' 0 'VERDICT: PASS'

# ---------------------------------------------------------------------------
# Ordinary states still report ordinarily
# ---------------------------------------------------------------------------

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"in_progress","conclusion":null},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'a run still in flight is PENDING' 2 'PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"failure"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'a genuinely failing check is FAIL' 1 'VERDICT: FAIL'

# ---------------------------------------------------------------------------
# ENG-1381 — a cancellation is an ABSENT verdict, not a negative one
# ---------------------------------------------------------------------------
#
# This block replaces a test that asserted `a cancelled check is FAIL, not a
# pass`. That assertion was the defect, not the guarantee: `Backend deploy to
# staging` sits in a single GLOBAL concurrency lane where a newer waiting
# request evicts the older, so 37% of its executions were cancelled over the
# 20h sampled — and every one of those PRs got FAIL from the gate CLAUDE.md
# mandates. agentweb#2491 had to be merged by overriding it.
#
# What replaces it is not "tolerate cancellations". It is the distinction the
# script already drew everywhere else: jobs whose evidence is REQUIRED must
# carry a positive success (asserted below), and a job no evidence was required
# from cannot block by failing to produce any.

# The real agentweb#2491 payload at head 9c07bb78d3, captured 2026-08-20.
# Every job green; the staging deploy evicted from its lane. This exact shape
# forced the override, and is the ENG-1381 AC6 regression.
PR2491_RUNS='[
  {"id":96166573894,"app":{"id":15368},"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"cancelled","check_suite":{"id":87513641148}},
  {"id":96162760452,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":87513641148}},
  {"id":96162760309,"app":{"id":15368},"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":87513641148}},
  {"id":96162760196,"app":{"id":15368},"name":"CI script tests","status":"completed","conclusion":"success","check_suite":{"id":87513641148}},
  {"id":96162634066,"app":{"id":15368},"name":"Dependabot Integrity Check","status":"completed","conclusion":"skipped","check_suite":{"id":87513634173}},
  {"id":96162640489,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":87513641148}},
  {"id":96162760245,"app":{"id":15368},"name":"EB resource/instance config conflict","status":"completed","conclusion":"success","check_suite":{"id":87513641148}},
  {"id":96162761465,"app":{"id":15368},"name":"Partner portal tests","status":"completed","conclusion":"skipped","check_suite":{"id":87513641148}}
]'

# AC1 + AC6. #2491 changed .github/workflows/tests.yml, which BACKEND_PATHS
# counts as a backend change, so this also proves the backend requirement is
# still evaluated (and satisfied) rather than skipped past.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '9c07bb78d38af550af0f2f3bec78d741d7a3a24a'
checkruns "${d}" "${PR2491_RUNS}"
changed_files "${d}" '.github/workflows/tests.yml
.github/scripts/merge-evidence.sh'
run_gate "${d}"
check 'ENG-1381 AC1/AC6: the real #2491 shape (only the evicted deploy cancelled) is PASS' 0 'VERDICT: PASS'

# AC2. Tolerating it silently is how a gate stops working unnoticed, so the
# cancellation must be NAMED on the pass path. Assert the job name and the
# non-blocking label together — either alone could pass for the wrong reason.
run_gate "${d}"
check 'ENG-1381 AC2: the tolerated cancellation is named in the PASS output' 0 'cancelled, NOT blocking'
run_gate "${d}"
check 'ENG-1381 AC2: and names the job itself' 0 'Backend deploy to staging (after tests pass)'

# AC3a. The same conclusion on a job the gate DOES require evidence from is not
# tolerated — it is the absence of the measurement, which is NO_EVIDENCE (3),
# not FAIL (1). The remedy differs: re-run, do not debug.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"cancelled"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
changed_files "${d}" 'backend/src/index.ts'
run_gate "${d}"
check 'ENG-1381 AC3: a cancelled BACKEND_JOBS member is NO_EVIDENCE, never a pass' 3 'Backend tests (agentMode) (cancelled)'

# AC3b. The discriminator is the job every other conclusion is read against, so
# a cancelled one makes the whole payload uninterpretable. Fails closed.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"cancelled"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'ENG-1381 AC3: a cancelled draft discriminator is NO_EVIDENCE, never a pass' 3 'was CANCELLED'

# AC4. The tolerance is for cancellations ONLY. A staging deploy that actually
# RAN and FAILED is a real negative verdict and still hard-fails — ENG-734/743
# exist to make that failure honest, and this change must not soften it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success"},
  {"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"failure"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
changed_files "${d}" 'backend/src/index.ts'
run_gate "${d}"
check 'ENG-1381 AC4: a FAILED staging deploy still blocks (ENG-734/743 intact)' 1 'Backend deploy to staging (after tests pass) (failure)'

# AC4, the other conclusions in `bad`. None of them moved.
for conc in neutral timed_out action_required stale; do
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  checkruns "${d}" '[
    {"name":"Detect changed projects","status":"completed","conclusion":"success"},
    {"name":"Some optional check","status":"completed","conclusion":"'"${conc}"'"},
    {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
  ]'
  run_gate "${d}"
  check "ENG-1381 AC4: '${conc}' is still a negative verdict and blocks" 1 "VERDICT: FAIL"
done

# A wholly cancelled run has no success to report, so the positive-execution
# requirement catches it even though nothing is in `bad` any more.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"cancelled"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"cancelled"}
]'
changed_files "${d}" 'backend/src/index.ts'
run_gate "${d}"
check 'ENG-1381: a run cancelled after the discriminator cannot pass a backend PR' 3 'VERDICT: NO_EVIDENCE'

# ENG-1381, raised by CodeRabbit on #2523 and confirmed as a real defect before
# being acted on.
#
# Section 7 accepts a required backend job on "did it EVER pass at this head",
# so a job with a cancelled attempt in one suite and a success in another
# passes — correctly, because the head SHA is immutable and a green suite at it
# tested exactly this code. But that job then ALSO appears in the cancelled
# list, and the first version of the PASS line claimed every name in that list
# was "outside the evidence set". For this job that is simply false.
#
# The verdict was right and only the explanation was wrong, which is exactly
# the failure this line exists to prevent: AC2 makes the gate trustworthy by
# saying out loud what it tolerated, and a message that misdescribes what it
# tolerated is worse than no message at all.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" '[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":20}},
  {"id":2,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"cancelled","check_suite":{"id":10}},
  {"id":3,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":20}},
  {"id":4,"app":{"id":15368},"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":20}},
  {"id":5,"app":{"id":15368},"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"cancelled","check_suite":{"id":20}}
]'
changed_files "${d}" 'backend/src/index.ts'
run_gate "${d}"
check 'ENG-1381: a required job with a cancelled attempt AND a success still PASSes' 0 'VERDICT: PASS'

# The cancelled ATTEMPT of a required job is reported as separately accounted
# for — never as something no evidence was required from.
run_gate "${d}"
check 'ENG-1381: a required job cancelled-attempt is not called outside the evidence set' 0 'not a tolerated gap: Backend tests (agentMode) (cancelled)'

# ...while a genuinely unrelated cancellation in the SAME payload is still
# named as outside it. Both lines have to be able to appear at once, which is
# why this is one fixture rather than two.
run_gate "${d}"
check 'ENG-1381: an unrelated cancellation is still named as outside the evidence set' 0 'none was required from these: Backend deploy to staging (after tests pass) (cancelled)'

# Evidence-set membership is EXACT. Written after the first implementation used
# jq's `inside`, which for strings matches on substring — so a job named
# "Backend tests" was classified as a member of the set purely because
# "Backend tests (agentMode)" contains it. Everywhere else in the gate a name
# is matched exactly so a rename fails closed instead of being absorbed by a
# partial match; this asserts the cancelled split obeys the same rule.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" '[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":20}},
  {"id":2,"app":{"id":15368},"name":"Backend tests","status":"completed","conclusion":"cancelled","check_suite":{"id":20}},
  {"id":3,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":20}},
  {"id":4,"app":{"id":15368},"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":20}}
]'
changed_files "${d}" 'backend/src/index.ts'
run_gate "${d}"
check 'ENG-1381: a name that is only a SUBSTRING of a required job is outside the set' 0 'none was required from these: Backend tests (cancelled)'



# A ready flip and a synchronize event can race and schedule two workflow runs
# for the same head. GitHub's commit check-runs endpoint returns both suites,
# newest first. The older run is then cancelled by workflow concurrency while
# the newer run completes successfully. Only the latest check context is live;
# flattening both suites makes the superseded cancellation poison the verdict.
SUPERSEDED_CANCELLED_RUN='[
  {"id":210,"app":{"id":15368},"check_suite":{"id":20},"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"id":211,"app":{"id":15368},"check_suite":{"id":20},"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"id":110,"app":{"id":15368},"check_suite":{"id":10},"name":"Detect changed projects","status":"completed","conclusion":"skipped"},
  {"id":111,"app":{"id":15368},"check_suite":{"id":10},"name":"EB resource/instance config conflict","status":"completed","conclusion":"cancelled"}
]'

# The workflow runs that PROVE suite 10 is superseded: same workflow, run 1
# cancelled, run 2 newer and successful. Without this the gate must not — and
# does not — drop anything, because supersession is never inferred from the
# check-run list alone.
SUPERSEDED_CANCELLED_WFRUNS='[
  {"id":901,"workflow_id":191827888,"run_number":1,"run_attempt":1,"status":"completed","conclusion":"cancelled","check_suite_id":10},
  {"id":902,"workflow_id":191827888,"run_number":2,"run_attempt":1,"status":"completed","conclusion":"success","check_suite_id":20}
]'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${SUPERSEDED_CANCELLED_RUN}"
workflowruns "${d}" "${SUPERSEDED_CANCELLED_WFRUNS}"
run_gate "${d}"
check 'a superseded cancelled workflow does not poison its successful replacement' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${SUPERSEDED_CANCELLED_RUN}"
workflowruns "${d}" "${SUPERSEDED_CANCELLED_WFRUNS}"
run_gate "${d}"
check 'the stale skipped discriminator is ignored in favour of the latest suite' 0 'Detect changed projects'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${SUPERSEDED_CANCELLED_RUN}"
workflowruns "${d}" "${SUPERSEDED_CANCELLED_WFRUNS}"
run_gate "${d}"
check 'the verdict reports how many superseded check-runs were ignored' 0 'ignored 2 superseded and/or retired-allowlisted check-run(s)'

# The inverse guards against a cosmetic dedupe that simply prefers success:
# the latest suite still owns the context when it is the failing one.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"id":210,"app":{"id":15368},"check_suite":{"id":20},"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"id":211,"app":{"id":15368},"check_suite":{"id":20},"name":"EB resource/instance config conflict","status":"completed","conclusion":"failure"},
  {"id":110,"app":{"id":15368},"check_suite":{"id":10},"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"id":111,"app":{"id":15368},"check_suite":{"id":10},"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'a latest failure still blocks even when a superseded suite passed' 1 'VERDICT: FAIL'

# A review finding on this PR: a `neutral` check sitting beside a success was
# excluded from every count, so the gate emitted PASS and silently dropped it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"neutral"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'a neutral check beside a success does NOT pass' 1 'VERDICT: FAIL'

# The generalisation: hard-coding "neutral" would leave the same hole open for
# the next conclusion GitHub adds. Anything outside the known sets must block.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Some Future Check","status":"completed","conclusion":"quarantined"},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'an unrecognised conclusion beside a success does NOT pass' 1 'does not recognise'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Odd Check","status":"completed","conclusion":null},
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check 'a completed check with a null conclusion does NOT pass' 1 'does not recognise'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' 'false' 'MERGED'
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'a non-open PR is not evaluated as mergeable' 3 'MERGED'

# ---------------------------------------------------------------------------
# Fail loud when the evidence surface itself is unreadable
# ---------------------------------------------------------------------------

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
printf 'not json at all\n' >"${d}/checkruns.json"
run_gate "${d}"
check 'unparseable check-run payload fails loud, never passes' 4 'unparseable'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
printf '1' >"${d}/checkruns_exit"
run_gate "${d}"
check 'a GitHub API error fails loud, never passes' 4 'failed'

d="$(new_fixture_dir)"
printf 'not json\n' >"${d}/pr_view.json"
checkruns "${d}" "${HEALTHY_RUNS}"
run_gate "${d}"
check 'unparseable PR payload fails loud, never passes' 4 'unparseable'

# A truncated page would silently hide the one job that failed.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
printf '{"total_count":40,"check_runs":%s}\n' "${HEALTHY_RUNS}" >"${d}/checkruns.json"
run_gate "${d}"
check 'a truncated check-run page fails loud, never passes' 4 'truncated'

# ---------------------------------------------------------------------------
# Superseded runs, against the verbatim payload that exposed the bug
# ---------------------------------------------------------------------------
#
# agentweb#2231 at 321fbdd6, captured unmodified on 2026-07-31 — the PR was
# pushed and flipped ready 13s later, cancel-in-progress killed run 4936
# (suite 83144420933) and run 4937 (suite 83144461834) carried the real result.
# Row order is the API's own, which is what made the discriminator's `last`
# land on the superseded `skipped`. Do not sort it.
SUPERSEDED_2231='[
  {"id":1,"app":{"id":15368},"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"success","check_suite":{"id":83144461834}},
  {"id":2,"app":{"id":15368},"name":"Partner portal tests","status":"completed","conclusion":"skipped","check_suite":{"id":83144461834}},
  {"id":3,"app":{"id":15368},"name":"CI script tests","status":"completed","conclusion":"skipped","check_suite":{"id":83144461834}},
  {"id":4,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":83144461834}},
  {"id":5,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":83144461834}},
  {"id":6,"app":{"id":15368},"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":83144461834}},
  {"id":7,"app":{"id":15368},"name":"Backend deploy to staging (after tests pass)","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":8,"app":{"id":15368},"name":"Partner portal tests","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":9,"app":{"id":15368},"name":"CI script tests","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":10,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":11,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":12,"app":{"id":15368},"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped","check_suite":{"id":83144420933}},
  {"id":13,"app":{"id":57789},"name":"CodeRabbit","status":"completed","conclusion":"success","check_suite":{"id":83144408061}},
  {"id":14,"app":{"id":15368},"name":"EB resource/instance config conflict","status":"completed","conclusion":"success","check_suite":{"id":83144461834}},
  {"id":15,"app":{"id":15368},"name":"EB resource/instance config conflict","status":"completed","conclusion":"cancelled","check_suite":{"id":83144420933}}
]'
SUPERSEDED_2231_WFRUNS='[
  {"id":30658029710,"workflow_id":191827888,"run_number":4936,"run_attempt":1,"status":"completed","conclusion":"cancelled","check_suite_id":83144420933},
  {"id":30658043619,"workflow_id":191827888,"run_number":4937,"run_attempt":1,"status":"completed","conclusion":"success","check_suite_id":83144461834}
]'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${SUPERSEDED_2231}"
workflowruns "${d}" "${SUPERSEDED_2231_WFRUNS}"
run_gate "${d}"
check 'the verbatim agentweb#2231 payload passes, as the PR really was' 0 'VERDICT: PASS'

# The third-party suite (83144408061) has no workflow run at all, so it can never be
# in the superseded set. Its success must survive the narrowing.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${SUPERSEDED_2231}"
workflowruns "${d}" "${SUPERSEDED_2231_WFRUNS}"
run_gate "${d}"
check 'a third-party suite with no workflow run is never treated as superseded' 0 'CodeRabbit'

# THE FALSE GREEN THIS MECHANISM EXISTS TO PREVENT.
#
# Two DIFFERENT workflows at one head, same GitHub App, sharing a job name
# ("test"). Neither is cancelled; both are live. The older one genuinely FAILED.
# A dedupe that keeps the highest suite id per App+name drops that failure and
# reports PASS — measured, not hypothesised. Supersession must come from the
# workflow-run API, where neither run qualifies, so the failure still blocks.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" '[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":100}},
  {"id":2,"app":{"id":15368},"name":"test","status":"completed","conclusion":"failure","check_suite":{"id":100}},
  {"id":3,"app":{"id":15368},"name":"test","status":"completed","conclusion":"success","check_suite":{"id":200}}
]'
workflowruns "${d}" '[
  {"id":11,"workflow_id":111,"run_number":5,"run_attempt":1,"status":"completed","conclusion":"failure","check_suite_id":100},
  {"id":12,"workflow_id":222,"run_number":9,"run_attempt":1,"status":"completed","conclusion":"success","check_suite_id":200}
]'
run_gate "${d}"
check 'a live failure sharing a job name with a newer workflow still blocks' 1 'test (failure)'

# A re-run WITHIN one suite is the case name-dedupe legitimately handles: same
# job, same suite, higher check-run id wins. This must keep working.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" '[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":100}},
  {"id":2,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"failure","check_suite":{"id":100}},
  {"id":3,"app":{"id":15368},"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":100}}
]'
workflowruns "${d}" '[
  {"id":11,"workflow_id":111,"run_number":5,"run_attempt":2,"status":"completed","conclusion":"success","check_suite_id":100}
]'
run_gate "${d}"
check 'a re-run within one suite supersedes its earlier failure' 0 'VERDICT: PASS'

# A workflow run exists before its first check-run row does. If an older run at
# the same head is already green, looking only at check-runs false-passes during
# that window even though GitHub still has a relevant run queued/in progress.
COMPLETED_GREEN_RUN='[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":100}},
  {"id":2,"app":{"id":15368},"name":"EB resource/instance config conflict","status":"completed","conclusion":"success","check_suite":{"id":100}}
]'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${COMPLETED_GREEN_RUN}"
workflowruns "${d}" '[
  {"id":11,"name":"Tests","workflow_id":111,"run_number":5,"status":"completed","conclusion":"success","check_suite_id":100},
  {"id":12,"name":"Tests","workflow_id":111,"run_number":6,"status":"queued","conclusion":null,"check_suite_id":200}
]'
run_gate "${d}"
check 'a newer queued workflow with no check-run rows is PENDING, never PASS' 2 'VERDICT: PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${COMPLETED_GREEN_RUN}"
workflowruns "${d}" '[
  {"id":11,"name":"Tests","workflow_id":111,"run_number":5,"status":"completed","conclusion":"success","check_suite_id":100},
  {"id":12,"name":"Tests","workflow_id":111,"run_number":6,"status":"queued","conclusion":null,"check_suite_id":200}
]'
run_gate "${d}"
check 'the workflow-level pending verdict names the run with no check rows' 2 'Tests (run 12: queued)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${COMPLETED_GREEN_RUN}"
workflowruns "${d}" '[
  {"id":11,"name":"Tests","workflow_id":111,"run_number":5,"status":"completed","conclusion":"success","check_suite_id":100},
  {"id":12,"name":"Tests","workflow_id":111,"run_number":6,"status":"in_progress","conclusion":null,"check_suite_id":200}
]'
run_gate "${d}"
check 'an in-progress workflow with no check-run rows is PENDING, never PASS' 2 'VERDICT: PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${COMPLETED_GREEN_RUN}"
workflowruns "${d}" '[
  {"id":11,"name":"Tests","workflow_id":111,"run_number":5,"status":"completed","conclusion":"success","check_suite_id":100}
]'
run_gate "${d}"
check 'a completed workflow with green check-runs still passes' 0 'VERDICT: PASS'

# Exclusion is driven by the workflow-run API alone: with no such data the gate
# must not invent a supersession. It fails closed rather than widening.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${SUPERSEDED_2231}"
workflowruns "${d}" '[]'
run_gate "${d}"
# Nothing is proven superseded, so the cancelled row SURVIVES narrowing — which
# is the property under test, and it is unchanged. ENG-1381 changed only what a
# surviving cancellation means: it is named on the pass path rather than
# counted as a failure. The assertion still proves survival, because this name
# is carried by two rows at this head (id 14 success, id 15 cancelled) and only
# the cancelled one renders with the conclusion suffix. Were the row wrongly
# dropped, the suffix would be absent.
check 'with no workflow-run data nothing is dropped and the cancelled row survives' 0 'EB resource/instance config conflict (cancelled)'

# A cancelled run with no newer run of the same workflow is the only evidence
# there is, and it is bad evidence. It is not superseded.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" '[
  {"id":1,"app":{"id":15368},"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":10}},
  {"id":2,"app":{"id":15368},"name":"EB resource/instance config conflict","status":"completed","conclusion":"cancelled","check_suite":{"id":10}}
]'
workflowruns "${d}" '[
  {"id":901,"workflow_id":191827888,"run_number":1,"run_attempt":1,"status":"completed","conclusion":"cancelled","check_suite_id":10}
]'
run_gate "${d}"
# Still not superseded — nothing newer exists — so the row survives to be
# reported. This fixture is the agentweb#2491 shape in miniature (discriminator
# green, one evicted job, run conclusion `cancelled`), and 21 of 21 sampled
# evictions produced exactly it, so it MUST NOT block: treating it as bad is
# precisely what forced the override.
check 'a lone cancelled run is not superseded, and is reported rather than dropped' 0 'EB resource/instance config conflict (cancelled)'

# The workflow-run API being unreadable is blindness, not a pass.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${SUPERSEDED_2231}"
workflowruns "${d}" "${SUPERSEDED_2231_WFRUNS}"
printf '1' >"${d}/workflowruns_exit"
run_gate "${d}"
check 'an unreadable workflow-run API is ERROR, never a pass' 4 'ERROR'

# A truncated workflow-run page could hide the newer run that supersedes a
# poison suite, silently resurrecting the false negative.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' false OPEN '321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
checkruns "${d}" "${SUPERSEDED_2231}"
printf '{"total_count":40,"workflow_runs":%s}\n' "${SUPERSEDED_2231_WFRUNS}" >"${d}/workflowruns.json"
run_gate "${d}"
check 'a truncated workflow-run page fails loud, never passes' 4 'truncated'

# ---------------------------------------------------------------------------
# ENG-1453 — a retired check-run left on GitHub cannot block forever
# ---------------------------------------------------------------------------
#
# ENG-1371 deleted the `Require Greptile Review` job. GitHub's
# commits/{sha}/check-runs endpoint keeps its last row forever — a new run
# cannot overwrite a job that no longer exists to schedule one. Live-verified
# 2026-08-24: agentweb#2417 and #2334 are otherwise green, unchanged PRs that
# still hard-fail this gate on nothing but that leftover `failure`.

# The real #2417 shape, trimmed: otherwise-healthy run, one retired failure.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success"},
  {"name":"CI script tests","status":"completed","conclusion":"skipped"},
  {"name":"Require Greptile Review","status":"completed","conclusion":"failure"}
]'
run_gate "${d}"
check 'ENG-1453: an otherwise-green run with only the retired check failing is PASS' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success"},
  {"name":"Require Greptile Review","status":"completed","conclusion":"failure"}
]'
run_gate "${d}"
check 'ENG-1453: the ignored retired check is named in the log, not silently dropped' 0 'ignored check-run(s) named on MERGE_EVIDENCE_RETIRED_CHECKS'

# A retired check with a SUCCESS conclusion is ignored too ("any conclusion") —
# it must not be counted toward the positive-success requirement either, since
# a leftover success from a deleted job describes nothing about this head.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Require Greptile Review","status":"completed","conclusion":"success"}
]'
run_gate "${d}"
check "ENG-1453: a retired check's success alone is still NO_EVIDENCE, not a pass" 3 'NO_EVIDENCE'

# The allowlist matches by exact name. A DIFFERENT, still-active failing check
# must keep blocking — this is not a general "ignore anything Greptile-shaped"
# rule, and CI-script/backend jobs must never be swallowed by it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"CI script tests","status":"completed","conclusion":"failure"},
  {"name":"Require Greptile Review","status":"completed","conclusion":"failure"}
]'
run_gate "${d}"
check 'ENG-1453: an active, currently-defined check still blocks alongside a retired one' 1 'CI script tests (failure)'

# Exact-name matching, not substring: a job whose name merely CONTAINS the
# allowlisted string must not be swallowed by it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Require Greptile Review (extended)","status":"completed","conclusion":"failure"}
]'
run_gate "${d}"
check 'ENG-1453: a similarly-named but distinct check is NOT swallowed by the allowlist' 1 'Require Greptile Review (extended) (failure)'

# ENG-502: the retired integration still emits pending check-runs on ready PRs.
for conclusion in pending failure success; do
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  if [ "${conclusion}" = pending ]; then
    review='"status":"in_progress","conclusion":null'
  else
    review="\"status\":\"completed\",\"conclusion\":\"${conclusion}\""
  fi
  checkruns "${d}" '[
    {"name":"Detect changed projects","status":"completed","conclusion":"success"},
    {"name":"Greptile Review",'"${review}"'}
  ]'
  run_gate "${d}"
  check "retired Greptile integration ${conclusion} is excluded" 0 'VERDICT: PASS'
done

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"CI script tests","status":"completed","conclusion":"failure"},
  {"name":"Greptile Review","status":"in_progress","conclusion":null}
]'
run_gate "${d}"
check 'active failure still blocks beside retired integration' 1 'CI script tests (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[{"name":"Greptile Review","status":"completed","conclusion":"success"}]'
run_gate "${d}"
check 'retired integration success is not execution evidence' 3 'NO_EVIDENCE'

# ---------------------------------------------------------------------------
# ENG-2506 — Opslane "nothing to verify" neutral is an abstention, not a fail
# ---------------------------------------------------------------------------
# Real shape from agentweb#3552 (2026-10-15).
opslane_run() { # $1 conclusion, $2 title
  printf '{"name":"Opslane","app":{"slug":"opslane"},"status":"completed","conclusion":"%s","output":{"title":"%s","summary":"This check doesn'"'"'t block the merge."}}' "$1" "$2"
}
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral 'Nothing Opslane can verify here')"'
]'
run_gate "${d}"
check 'ENG-2506: Opslane neutral nothing-to-verify alone does not block' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral 'Nothing to verify in this PR')"'
]'
run_gate "${d}"
check 'ENG-2506: Opslane alternate abstention title does not block' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral 'Nothing to verify')"'
]'
run_gate "${d}"
check 'ENG-2506: a near-miss abstention title still blocks' 1 'Opslane (neutral)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run failure 'Nothing Opslane can verify here')"'
]'
run_gate "${d}"
check 'ENG-2506: Opslane failure still blocks' 1 'Opslane (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral 'Opslane found 2 risks')"'
]'
run_gate "${d}"
check 'ENG-2506: Opslane neutral with any other title still blocks' 1 'Opslane (neutral)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane couldn't test this commit")"'
]'
run_gate "${d}"
check '#3967: Opslane could-not-test abstention does not block' 0 'VERDICT: PASS'

# ENG-3102 — a fourth abstention wording. Real check-run from agentweb#4134 at
# head 1e3d1e2ec (id 133303033669, 2026-11-16): Opslane did not run at all.
opslane_didnt_verify() { # $1 conclusion
  printf '{"id":133303033669,"name":"Opslane","app":{"slug":"opslane"},"status":"completed","conclusion":"%s","started_at":"2026-11-16T12:43:57Z","completed_at":"2026-11-16T12:43:57Z","output":{"title":"Opslane didn'"'"'t verify this commit","summary":"Opslane didn'"'"'t run on this commit (a daily limit, the plan, or a setup change). Push again or start a run to verify it. This check doesn'"'"'t block the merge."}}' "$1"
}
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend build","status":"completed","conclusion":"success"},
  '"$(opslane_didnt_verify neutral)"'
]'
run_gate "${d}"
check 'ENG-3102: Opslane did-not-verify abstention does not block' 0 'VERDICT: PASS'
check 'ENG-3102: the dropped did-not-verify run is named in the log' 0 'ignored 1 Opslane (neutral) check-run(s) with an abstention title'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_didnt_verify failure)"'
]'
run_gate "${d}"
check 'ENG-3102: an Opslane failure with the did-not-verify title still blocks' 1 'Opslane (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane didn't verify")"'
]'
run_gate "${d}"
check 'ENG-3102: a near-miss did-not-verify title still blocks' 1 'Opslane (neutral)'

# ENG-3251 — a fifth abstention wording, seen on #4343/#4141/#4344.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane couldn't verify this commit")"'
]'
run_gate "${d}"
check 'ENG-3251: Opslane could-not-verify abstention does not block' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run failure "Opslane couldn't verify this commit")"'
]'
run_gate "${d}"
check 'ENG-3251: an Opslane failure with the could-not-verify title still blocks' 1 'Opslane (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane couldn't verify")"'
]'
run_gate "${d}"
check 'ENG-3251: a near-miss could-not-verify title still blocks' 1 'Opslane (neutral)'

# ENG-3627 — a sixth abstention wording, seen on #4764/#4078: Opslane ran out of time.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane didn't finish verifying this commit")"'
]'
run_gate "${d}"
check 'ENG-3627: Opslane did-not-finish abstention does not block' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run failure "Opslane didn't finish verifying this commit")"'
]'
run_gate "${d}"
check 'ENG-3627: an Opslane failure with the did-not-finish title still blocks' 1 'Opslane (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_run neutral "Opslane didn't finish")"'
]'
run_gate "${d}"
check 'ENG-3627: a near-miss did-not-finish title still blocks' 1 'Opslane (neutral)'

cr_run() { # $1 conclusion, $2 title
  printf '{"name":"CodeRabbit","app":{"slug":"coderabbitai"},"status":"completed","conclusion":"%s","output":{"title":"%s"}}' "$1" "$2"
}
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(cr_run neutral 'Review rate limited')"'
]'
run_gate "${d}"
check '#3967: CodeRabbit rate-limited neutral does not block' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(cr_run neutral 'Review found issues')"'
]'
run_gate "${d}"
check '#3967: CodeRabbit neutral with any other title still blocks' 1 'CodeRabbit (neutral)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(cr_run failure 'Review rate limited')"'
]'
run_gate "${d}"
check '#3967: CodeRabbit failure still blocks' 1 'CodeRabbit (failure)'

# ---------------------------------------------------------------------------
# ENG-2833 — a hung in_progress Opslane run is not a verdict
# ---------------------------------------------------------------------------
# NOW = 2026-11-06T03:42:57Z; real shape from agentweb#3907.
eng2833_now=1793936577
opslane_live() { # $1 started_at, $2 name, $3 slug
  printf '{"name":"%s","app":{"slug":"%s"},"status":"in_progress","conclusion":null,"started_at":"%s"}' "${2:-Opslane}" "${3:-opslane}" "$1"
}
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_live '2026-11-06T02:42:22Z')"'
]'
MERGE_EVIDENCE_NOW="${eng2833_now}" run_gate "${d}"
check 'ENG-2833: Opslane in_progress past the threshold does not block' 0 'VERDICT: PASS'
check 'ENG-3509: the dropped run is logged with the 60 minute default' 0 'ignored 1 Opslane check-run(s) still running after 60m'

# ENG-3509 — healthy runs take up to 39 minutes; 45 minutes is still testing.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_live '2026-11-06T02:57:57Z')"'
]'
MERGE_EVIDENCE_NOW="${eng2833_now}" run_gate "${d}"
check 'ENG-3509: an Opslane run 45 minutes in still holds' 2 'PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_live '2026-11-06T03:30:00Z')"'
]'
MERGE_EVIDENCE_NOW="${eng2833_now}" run_gate "${d}"
check 'ENG-2833: a fresh Opslane run still holds' 2 'PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_live '2026-11-06T01:00:00Z' 'Backend build' 'github-actions')"'
]'
MERGE_EVIDENCE_NOW="${eng2833_now}" run_gate "${d}"
check 'ENG-2833: an old non-Opslane run still holds' 2 'PENDING'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  '"$(opslane_live '2026-11-06T01:00:00Z')"'
]'
MERGE_EVIDENCE_NOW="${eng2833_now}" run_gate "${d}"
check 'ENG-2833: a dropped hung Opslane run is not evidence' 3 'NO_EVIDENCE'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Opslane","app":{"slug":"impostor"},"status":"completed","conclusion":"neutral","output":{"title":"Nothing Opslane can verify here"}}
]'
run_gate "${d}"
check 'ENG-2506: a non-Opslane app using the same name/title still blocks' 1 'Opslane (neutral)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "[$(opslane_run neutral 'Nothing Opslane can verify here')]"
run_gate "${d}"
check 'ENG-2506: an Opslane abstention alone is not execution evidence' 3 'NO_EVIDENCE'

# ---------------------------------------------------------------------------
# Regression proof — the previous procedure returns a false green here
# ---------------------------------------------------------------------------
#
# What agents actually did before this script: run `gh pr checks <n>` and branch
# on its exit code. Captured live on 2026-07-31 against agentweb#2231, whose
# only run is the all-skipped draft run: `gh pr checks` renders every skipped
# job as "skipping" and exits 0. Nothing distinguishes that from a real pass.

d="$(new_fixture_dir)"
cat >"${d}/pr_checks.txt" <<'EOF'
Backend deploy to staging (after tests pass)	skipping	0	https://github.com/...
Backend tests (agentMode)	skipping	0	https://github.com/...
Backend tests (all other + coverage)	skipping	0	https://github.com/...
CI script tests	skipping	0	https://github.com/...
Partner portal tests	skipping	0	https://github.com/...
Detect changed projects	skipping	0	https://github.com/...
Detect changed projects	pass	26s	https://github.com/...
EOF
printf '0' >"${d}/pr_checks_exit"

old_logic() {
  MERGE_EVIDENCE_MOCK_DIR="${d}" gh pr checks 2231 --repo AgentWebPro/agentweb >/dev/null 2>&1
}
old_logic
old_exit=$?

TESTS_RUN=$((TESTS_RUN + 1))
if [ "${old_exit}" -eq 0 ]; then
  printf 'ok    regression proof: the old "gh pr checks" procedure exits 0 on the ENG-757 draft run (the false green)\n'
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf 'FAIL  regression proof: expected the old procedure to exit 0, got %s\n' "${old_exit}"
fi

# And the new gate refuses the identical state.
d2="$(new_fixture_dir)"
pr_view "${d2}" 'MERGEABLE'
checkruns "${d2}" "${DRAFT_RUN_RUNS}"
run_gate "${d2}"
check 'regression proof: the new gate refuses that same state' 3 'NO_EVIDENCE'

# ---------------------------------------------------------------------------
# ENG-915 AC4 — a gate may reorder work, it must not reduce evidence
# ---------------------------------------------------------------------------
#
# Gating the backend suite on another job gives its `skipped` a third
# meaning: "the gate did not pass". Every case below is a state that reads as a
# clean PASS to the pre-ENG-915 gate, because the discriminator executed and
# nothing failed. The suite simply never ran.

# The state that makes this urgent rather than theoretical. `re-run failed jobs`
# appends to the SAME check suite, so re-running only the gate turns it green
# and leaves the earlier skips beside it — a payload in which every visible
# signal is success and the tests were never executed at this head.
GATED_RERUN_RUNS='[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped"},
  {"name":"Partner portal tests","status":"completed","conclusion":"skipped"},
  {"name":"CI script tests","status":"completed","conclusion":"skipped"}
]'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${GATED_RERUN_RUNS}"
changed_files "${d}" 'backend/src/services/db.ts'
run_gate "${d}"
check 'a backend diff whose suite was gate-skipped is NO_EVIDENCE, not PASS' 3 'Backend tests (agentMode) (skipped)'

# The same payload with a diff the path filter really does exclude. The skip is
# then legitimate and the verdict must stay PASS — the new rule has to fire on
# the diff, not on the mere presence of a skipped backend job, or it would
# block every frontend-only PR.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${GATED_RERUN_RUNS}"
changed_files "${d}" 'partner-portal/src/App.tsx
customer-portal/src/main.tsx'
run_gate "${d}"
check 'a frontend-only diff still passes with the backend suite skipped' 0 'PASS'

# ENG-743: tests.yml and eb-deploy.sh are classified as backend changes by the
# workflow's own paths filter, so they carry the same requirement. Mirrored
# here, because a PR editing this very gate is exactly the one that must not be
# able to exempt itself from it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${GATED_RERUN_RUNS}"
changed_files "${d}" '.github/workflows/tests.yml'
run_gate "${d}"
check 'editing tests.yml counts as a backend change and needs the suite' 3 'NO_EVIDENCE'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${GATED_RERUN_RUNS}"
changed_files "${d}" '.github/scripts/eb-deploy.sh'
run_gate "${d}"
check 'editing eb-deploy.sh counts as a backend change and needs the suite' 3 'NO_EVIDENCE'

# The prefixes are anchored at the start of the path. A regex over these
# strings would match `backend/` anywhere in the path and quietly demand the
# backend suite of a portal-only PR.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${GATED_RERUN_RUNS}"
changed_files "${d}" 'partner-portal/src/backend/client.ts'
run_gate "${d}"
check 'a nested path merely containing "backend/" is not a backend change' 0 'PASS'

# A backend diff with the suite genuinely green is the case the whole gate
# exists to let through.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a backend diff with a green suite passes' 0 'PASS'

# Absent is not the same as skipped, and must not be the same as passed either:
# a payload that simply never mentions the job is the ENG-757 shape again.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"Detect changed projects","status":"completed","conclusion":"success"}
]'
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a backend diff with the suite absent entirely is NO_EVIDENCE' 3 '(ABSENT)'

# A re-run at a head whose suite already went green must not lose that result.
# Suite 100 ran the tests to success; suite 200 is a re-run whose discriminator
# came back below 5/5, so the tests skipped. The head is unchanged, so the
# green in suite 100 tested exactly this code. Reporting NO_EVIDENCE here would
# be wrong on the facts AND unfixable by the author, since pushing anything to
# clear it changes the head this evidence belongs to.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success","check_suite":{"id":100},"id":1},
  {"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":100},"id":2},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":100},"id":3},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":100},"id":4},
  {"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":200},"id":5},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped","check_suite":{"id":200},"id":6},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped","check_suite":{"id":200},"id":7}
]'
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a re-run that skipped the suite does not discard an earlier green at the same head' 0 'PASS'

# The safety half of the same rule: "ever passed" must not become "ignore a
# later failure". A failing re-run is caught by the classification pass long
# before the backend requirement is consulted, so the earlier success cannot
# rescue it.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success","check_suite":{"id":100},"id":1},
  {"name":"Detect changed projects","status":"completed","conclusion":"success","check_suite":{"id":100},"id":2},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"success","check_suite":{"id":100},"id":3},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"success","check_suite":{"id":100},"id":4},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"failure","check_suite":{"id":200},"id":6}
]'
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'an earlier green never masks a later failure at the same head' 1 'FAIL'

# The backend requirement must never be the reason a PR is blocked when some
# OTHER, accurate reason applies — and it must never fire on a PR the path
# filter legitimately excluded. Both depend on section 7 staying LAST, after
# the draft, failure and pending verdicts. That ordering is load-bearing and
# otherwise undefended: hoisting section 7 above the pending check would block
# every backend PR while its suite is still running, and nothing else here
# would notice. These cases pin the ordering by its observable effect.

# Draft: the draft verdict, not the backend block. The discriminator is skipped on a
# draft, which is exactly the "a check was skipped, is that a problem?" shape.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' 'true'
checkruns "${d}" "${DRAFT_RUN_RUNS}"
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a draft backend PR reports DRAFT, not the backend-suite block' 3 'is a draft'

# Discriminator failed: the failure is the reason, and it is named. Reporting
# NO_EVIDENCE here would send the reader looking for a missing run when the
# actual problem is a review that said no.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"Detect changed projects","status":"completed","conclusion":"failure"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped"}
]'
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a failed-discriminator backend PR reports FAIL, not the backend-suite block' 1 'FAIL'

# Mid-suite: PENDING. This is the one that would bite hardest if the ordering
# regressed, because it is the normal state of every backend PR for ~15 min.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"in_progress","conclusion":null},
  {"name":"Backend tests (all other + coverage)","status":"in_progress","conclusion":null}
]'
changed_files "${d}" 'backend/src/server.ts'
run_gate "${d}"
check 'a backend PR mid-suite reports PENDING, not the backend-suite block' 2 'PENDING'

# And the whole class of diffs the backend filter legitimately excludes. Each
# skips the suite for a good reason and must still pass — including the two
# CI-path files that are deliberately NOT backend paths, which is the easiest
# place to over-reach when widening BACKEND_PATHS later.
NON_BACKEND_RUNS='[
  {"name":"EB resource/instance config conflict","status":"completed","conclusion":"success"},
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  {"name":"Backend tests (agentMode)","status":"completed","conclusion":"skipped"},
  {"name":"Backend tests (all other + coverage)","status":"completed","conclusion":"skipped"},
  {"name":"Partner portal tests","status":"completed","conclusion":"skipped"},
  {"name":"CI script tests","status":"completed","conclusion":"skipped"}
]'
for non_backend in \
  'partner-portal/src/App.tsx' \
  '.github/workflows/deploy.yml' \
  '.github/scripts/merge-evidence.sh' \
  'docs/readme.md' \
  'agent-engine/web_agent.py'; do
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  checkruns "${d}" "${NON_BACKEND_RUNS}"
  changed_files "${d}" "${non_backend}"
  run_gate "${d}"
  check "a PR touching only ${non_backend} passes with the suite skipped" 0 'PASS'
done

# Renames and the backend classifier (review P1 on ENG-1003). The workflow's
# path filter classifies on the POST-rename path, so the gate must too:
#
# 1. A file renamed OUT of the backend does not schedule the backend jobs.
#    Gating on its old name would demand evidence the workflow never produced —
#    a NO_EVIDENCE the author cannot fix by re-running anything.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${NON_BACKEND_RUNS}"
changed_files "${d}" "$(printf 'docs/service-notes.md\tbackend/src/serviceNotes.ts')"
run_gate "${d}"
check 'a rename OUT of backend/ passes with the suite skipped (classified on current path)' 0 'PASS'

# 2. A file renamed INTO the backend is a backend change under its current
#    name, and the requirement still bites when the suite did not run.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${NON_BACKEND_RUNS}"
changed_files "${d}" "$(printf 'backend/src/serviceNotes.ts\tdocs/service-notes.md')"
run_gate "${d}"
check 'a rename INTO backend/ still requires the backend suite' 3 'changes backend paths'

# Renaming a job must fail closed rather than delete the requirement. With the
# override pointing at a name nothing reports, the gate blocks.
TESTS_RUN=$((TESTS_RUN + 1))
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
changed_files "${d}" 'backend/src/server.ts'
LAST_OUTPUT="$(MERGE_EVIDENCE_MOCK_DIR="${d}" REPO='AgentWebPro/agentweb' PR_NUMBER='2231' \
  GH_TOKEN='mock' MERGE_EVIDENCE_BACKEND_JOBS='Backend tests (renamed)' \
  bash "${GATE_SCRIPT}" 2>&1)"
LAST_EXIT=$?
check 'MERGE_EVIDENCE_BACKEND_JOBS is honoured and an unknown name fails closed' 3 'Backend tests (renamed) (ABSENT)'

# An unreadable diff is an ERROR, not a verdict: the gate cannot tell whether
# the requirement applies, which is a statement about the API, not the PR.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
printf '1' >"${d}/files_exit"
run_gate "${d}"
check 'an unreadable changed-files API is ERROR, never a pass' 4 'ERROR'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
changed_files "${d}" ''
run_gate "${d}"
check 'an empty changed-files list is ERROR, never a pass' 4 'ERROR'

# ---------------------------------------------------------------------------
# ENG-1003: the evidence must describe the merge that would actually happen
# ---------------------------------------------------------------------------
#
# Everything above establishes that a real run executed at this head and nothing
# failed. That is a statement about the PR's own code. It is NOT a statement
# about the merge, because `refs/pull/N/merge` — what the suite actually checks
# out on a `pull_request` event — was built against whatever `main` was when the
# run started. Commits that land on `main` afterwards are outside the evidence.
#
# Today nothing in this gate notices that. The freshness property is enforced
# only by GitHub's `strict` branch-protection flag, which pays for it by forcing
# a full ~34-runner-minute revalidation of EVERY open PR after EVERY merge —
# 25 of agentweb's 35 open PRs were BEHIND with 0 CLEAN when ENG-1003 was filed.
#
# So the property moves here, where it can be checked precisely and for free:
# a base that moved only matters if it moved a file this PR also touches.
# Overlap is the thing that can invalidate a green suite; everything else is
# GitHub being conservative because it cannot read a diff.
#
# This is strictly a TIGHTENING. Before this block the gate passed a PR whose
# tested merge base was hundreds of commits stale without comment.

GREEN_HEAD='321fbdd6f2b93d13d6216aa10b15747dad8bb64c'
GREEN_WF='[
  {"id":11,"name":"Tests","workflow_id":111,"run_number":5,"status":"completed","conclusion":"success","check_suite_id":100}
]'

# A PR that is green at its head, touching one non-backend file, in the given
# mergeStateStatus. Section 7 is not exercised (the file is not a backend path),
# so every verdict below is attributable to the staleness rule alone.
green_pr() {
  local dir="$1" merge_state="$2"
  pr_view "${dir}" 'MERGEABLE' false OPEN "${GREEN_HEAD}" "${merge_state}" 'main'
  checkruns "${dir}" "${COMPLETED_GREEN_RUN}"
  workflowruns "${dir}" "${GREEN_WF}"
  changed_files "${dir}" 'partner-portal/src/App.tsx'
}

# 1. The case the rule exists for: main moved a file this PR also edits, so the
#    green suite was run against a merge result that no longer exists.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
base_compare "${d}" 12 'partner-portal/src/App.tsx
backend/src/services/db.ts'
run_gate "${d}"
check 'ENG-1003: a stale base that moved a file this PR touches is NO_EVIDENCE' 3 'partner-portal/src/App.tsx'

# 2. The saving. The base moved, but nowhere near this PR's diff, so the tested
#    merge result is still the one that would land. This is the verdict that
#    makes turning `strict` off safe rather than reckless.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
base_compare "${d}" 12 'docs/README.md
customer-portal/src/Other.tsx'
run_gate "${d}"
check 'ENG-1003: a stale base with no overlapping file still PASSes' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
base_compare "${d}" 12 'docs/README.md'
run_gate "${d}"
check 'ENG-1003: the non-overlapping pass says the base moved and why it is safe' 0 'base has moved 12 commit'

# 3. Fail closed when the comparison itself cannot be read. A gate that cannot
#    see the base must not certify freshness.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
printf '7\n' >"${d}/compare_exit"
run_gate "${d}"
check 'ENG-1003: an unreadable base comparison is ERROR, never a pass' 4 'ERROR'

# 4. GitHub's compare endpoint caps `files` at 300. A truncated list cannot
#    prove the ABSENCE of an overlap, and this PR's files are deliberately
#    absent from it — so without the cap check this fixture would false-PASS.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
base_compare "${d}" 400 "$(seq 1 300 | sed 's|^|unrelated/f|; s|$|.ts|')"
run_gate "${d}"
check 'ENG-1003: a truncated base file list cannot prove no overlap, so NO_EVIDENCE' 3 'truncat'

# 5. The freshness check keys on `ahead_by`, never on the displayed merge
#    state: mergeStateStatus reports one dominant state, so a PR that is behind
#    AND awaiting a required review reads BLOCKED, not BEHIND. A gate that
#    trusted the label would false-PASS exactly this fixture.
d="$(new_fixture_dir)"
green_pr "${d}" 'BLOCKED'
base_compare "${d}" 12 'partner-portal/src/App.tsx'
run_gate "${d}"
check 'ENG-1003: a behind base hidden under BLOCKED still fails freshness' 3 'partner-portal/src/App.tsx'

# 5b. A genuinely current PR (compare says the base has not moved) passes, and
#     an unreadable comparison is now an ERROR for every PR, not only BEHIND
#     ones — the comparison is the evidence, so its absence fails closed.
d="$(new_fixture_dir)"
green_pr "${d}" 'CLEAN'
base_compare "${d}" 0 ''
run_gate "${d}"
check 'ENG-1003: a current base (ahead_by 0) still PASSes' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
green_pr "${d}" 'CLEAN'
printf '9\n' >"${d}/compare_exit"
run_gate "${d}"
check 'ENG-1003: an unreadable comparison fails closed even when the state reads CLEAN' 4 'ERROR'

# 6. Renames participate under both paths: the base renamed the file this PR
#    edits, so the overlap only exists via `previous_filename`. Filename-only
#    projection would false-PASS this.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
printf '%s\n' '{"ahead_by":3,"files":[{"filename":"partner-portal/src/AppRenamed.tsx","previous_filename":"partner-portal/src/App.tsx"}]}' >"${d}/compare.json"
run_gate "${d}"
check 'ENG-1003: a base rename of a file this PR edits is caught via previous_filename' 3 'partner-portal/src/App.tsx'

# 6b. The PR side of the same coin: this PR renamed the file, the base edited
#     it under the old name. The overlap only exists via the PR's
#     previous_filename, which the current-path-only backend classifier must
#     not have stripped from the overlap list.
d="$(new_fixture_dir)"
green_pr "${d}" 'BEHIND'
changed_files "${d}" "$(printf 'partner-portal/src/AppRenamed.tsx\tpartner-portal/src/App.tsx')"
base_compare "${d}" 3 'partner-portal/src/App.tsx'
run_gate "${d}"
check 'ENG-1003: a PR rename of a file the base edits is caught via the PR previous_filename' 3 'partner-portal/src/App.tsx'

# ---------------------------------------------------------------------------
# Invariant guard — the discriminator must stay draft-gated ONLY
# ---------------------------------------------------------------------------
#
# The gate's ability to tell a draft skip from a path-filter skip rests entirely
# on the discriminator job being conditioned on draft state and nothing else
# that can vary independently of draft state. Add a path filter to that job and
# every assertion above still passes while the real gate quietly stops working,
# because a path-skipped discriminator is indistinguishable from a
# draft-skipped one. Assert the workflow here so the invariant breaks loudly,
# in CI, in the PR that breaks it.
#
# ENG-1371: the discriminator moved from `Require Greptile Review` to
# `detect-changes` when Greptile was dropped as a vendor and its job deleted.
# The new one is a BETTER fit for this invariant, not merely an available one.
# `greptile-review` needed `always() &&` in front of its draft check because it
# declared `needs: [detect-changes, backend-tests-a, backend-tests-b]`, and
# GitHub implicitly ANDs an `if:` with `success()` whenever the expression names
# no status-check function — so a path-filtered skip of backend-tests-a/b on a
# non-backend PR would have silently skipped the discriminator too, which is
# precisely the ambiguity this invariant exists to prevent. `detect-changes` is
# the ROOT of the job graph with no `needs:` at all, so no upstream skip can
# reach it and the bare draft check is exactly right.
#
# Both halves are asserted below. If `detect-changes` ever gains a `needs:`,
# this has to grow the `always() &&` guard back, or the gate silently reverts to
# reading a propagated skip as "this was a draft run".

WORKFLOW="$(cd "${SCRIPT_DIR}/../.." && pwd)/.github/workflows/tests.yml"
DISCRIMINATOR_IF="$(awk '
  /^  detect-changes:/ { in_job = 1; next }
  in_job && /^  [a-z]/ { exit }
  in_job && /^    if:/ { sub(/^    if: */, ""); print; exit }
' "${WORKFLOW}")"
DISCRIMINATOR_NEEDS="$(awk '
  /^  detect-changes:/ { in_job = 1; next }
  in_job && /^  [a-z]/    { exit }
  in_job && /^    needs:/ { print; exit }
' "${WORKFLOW}")"

TESTS_RUN=$((TESTS_RUN + 1))
if [ "${DISCRIMINATOR_IF}" = "github.event.pull_request.draft == false" ] && [ -z "${DISCRIMINATOR_NEEDS}" ]; then
  printf "ok    invariant: the 'Detect changed projects' job is gated on draft state alone, with no needs:\n"
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf "FAIL  invariant: 'Detect changed projects' must be gated on 'draft == false' with no needs:.\n"
  printf "      Found if: '%s'  needs: '%s'\n" "${DISCRIMINATOR_IF}" "${DISCRIMINATOR_NEEDS}"
  printf "      merge-evidence.sh uses this job to tell a draft-time run from a path-filtered\n"
  printf "      skip. A path filter here, or an upstream job that can skip into it, destroys that.\n"
fi

# ENG-679: branch protection counts a skipped required check as passed, so a
# draft run must not report this job under the required name.
TESTS_RUN=$((TESTS_RUN + 1))
DISCRIMINATOR_NAME="$(awk '
  /^  detect-changes:/ { in_job = 1; next }
  in_job && /^  [a-z]/ { exit }
  in_job && /^    name:/ { sub(/^    name: */, ""); print; exit }
' "${WORKFLOW}")"
if [ "${DISCRIMINATOR_NAME}" = "\${{ github.event.pull_request.draft && 'Detect changed projects (draft)' || 'Detect changed projects' }}" ]; then
  printf "ok    invariant: a draft run does not report the required check 'Detect changed projects'\n"
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf "FAIL  invariant: a draft run must not report the required check 'Detect changed projects'. Found name: '%s'\n" "${DISCRIMINATOR_NAME}"
fi

# ---------------------------------------------------------------------------
# Invariant guard — nothing may be serialized in front of the backend suites
# ---------------------------------------------------------------------------
#
# ENG-1039 reversed ENG-915's ordering: the reviewer check failed 61% of the
# time over 2026-08-01..10 and every failure skipped the backend suite (303
# skipped executions), destroying the run's test evidence and forcing a full
# ~31-min re-run. ENG-1371 removed that reviewer entirely, but the invariant is
# about the SHAPE, not the vendor: test evidence must be produced independently
# of anything that can fail for a non-test reason.
#
# So this no longer greps for a vendor name — that check went vacuous the moment
# the job was deleted, which is exactly how an invariant quietly stops working.
# It asserts the positive property instead: these jobs depend on `detect-changes`
# and NOTHING else. Any new dependency — a reviewer, a lint gate, an approval
# job — fails here, in the PR that adds it.

GATE_SH="${SCRIPT_DIR}/merge-evidence.sh"

for job_key in backend-build partner-build; do
  # Collect the job's whole header (needs + the `>-` if block scalar) so a
  # dependency reintroduced in either field is caught.
  # Comment lines are dropped: they legitimately narrate the ENG-1039 history
  # and would otherwise trip the substring check below.
  JOB_HEADER="$(awk -v job="  ${job_key}:" '
    $0 == job            { in_job = 1; next }
    in_job && /^  [a-z]/ { exit }
    in_job && /^    steps:/ { exit }
    in_job && /^ *#/     { next }
    in_job               { print }
  ' "${WORKFLOW}" | tr '\n' ' ')"

  JOB_NEEDS="$(awk -v job="  ${job_key}:" '
    $0 == job               { in_job = 1; next }
    in_job && /^  [a-z]/    { exit }
    in_job && /^    needs:/ { sub(/^    needs: */, ""); print; exit }
  ' "${WORKFLOW}")"

  TESTS_RUN=$((TESTS_RUN + 1))
  # ENG-1277: here-string, not a pipe — see the check() fix above for why.
  if [ "${JOB_NEEDS}" = "detect-changes" ]; then
    printf "ok    invariant: %s depends on detect-changes and nothing else\n" "${job_key}"
  else
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf "FAIL  invariant: %s must declare exactly 'needs: [detect-changes]'.\n" "${job_key}"
    printf "      Found: '%s'\n" "${JOB_NEEDS}"
    printf "      Build evidence must not be serialized behind an unrelated gate.\n"
  fi

  surface='backend'
  [ "${job_key}" = 'partner-build' ] && surface='partner'
  TESTS_RUN=$((TESTS_RUN + 1))
  if grep -qF "github.event.pull_request.draft == false" <<<"${JOB_HEADER}" \
     && grep -qF "needs.detect-changes.outputs.${surface} == 'true'" <<<"${JOB_HEADER}"; then
    printf "ok    invariant: %s keeps the draft and %s-path gates\n" "${job_key}" "${surface}"
  else
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf "FAIL  invariant: %s must keep the draft gate and backend path filter.\n" "${job_key}"
    printf "      Found: '%s'\n" "${JOB_HEADER}"
  fi
done

for job_name in 'Backend build' 'Partner portal build'; do
  TESTS_RUN=$((TESTS_RUN + 1))
  if grep -qF "name: ${job_name}" "${WORKFLOW}"; then
    printf "ok    invariant: required build job '%s' exists in tests.yml\n" "${job_name}"
  else
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf "FAIL  invariant: required build job '%s' is missing from tests.yml.\n" "${job_name}"
  fi
done

# BACKEND_PATHS hand-mirrors the `backend` filter in tests.yml, and the two
# drift in one direction silently: adding a path to the workflow filter widens
# what the suite runs on, while the requirement here keeps applying to the old,
# narrower set. The result is a file that triggers the backend suite but is not
# required to have run it — the exact hole this section closes, reopened. Only
# the reverse (a path here that the filter dropped) is loud, because it demands
# a suite that never runs.
TESTS_RUN=$((TESTS_RUN + 1))
# `backend/**` in the filter is the prefix `backend/` here; quotes and the glob
# suffix are normalised away so the two are compared as the same kind of thing.
filter_paths="$(awk '
  /^            backend:$/ { in_filter = 1; next }
  in_filter && /^            [a-z]+:$/ { exit }
  in_filter && /^              - / {
    sub(/^              - /, ""); gsub(/'"'"'/, ""); sub(/\*\*$/, ""); print
  }
' "${WORKFLOW}" | sort)"
gate_paths="$(sed -n "/^BACKEND_PATHS='/,/'$/p" "${GATE_SH}" \
  | sed -e "s/^BACKEND_PATHS='//" -e "s/'$//" | sort)"

if [ "${filter_paths}" = "${gate_paths}" ]; then
  printf "ok    invariant: BACKEND_PATHS mirrors the workflow's backend paths filter\n"
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf "FAIL  invariant: BACKEND_PATHS has drifted from the backend filter in tests.yml.\n"
  printf "      tests.yml: %s\n" "$(printf '%s' "${filter_paths}" | tr '\n' ' ')"
  printf "      this gate: %s\n" "$(printf '%s' "${gate_paths}" | tr '\n' ' ')"
  printf "      A path the filter has and this gate does not is a file that triggers the\n"
  printf "      backend suite without being required to have run it.\n"
fi

# Two jobs sharing a per-PR concurrency group cancel each other, which is the
# problem ENG-915 design wrinkle 4 warns must not come back: the reorder means
# the reviewer gate then decided whether the suite ran at all, so a group
# collision involving it would silently cancel the tests rather than merely
# delay them. Distinct groups are what let these jobs run in the same workflow
# without racing, so assert every group is unique.
TESTS_RUN=$((TESTS_RUN + 1))
dupe_group="$(grep '^      group:' "${WORKFLOW}" | sort | uniq -d)"
if [ -z "${dupe_group}" ]; then
  printf "ok    invariant: every job's concurrency group is unique (ENG-915 AC5)\n"
else
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf "FAIL  invariant: two jobs share a concurrency group, so they will cancel each other:\n"
  printf "      %s\n" "${dupe_group}"
fi

# ---------------------------------------------------------------------------
# ENG-2116: Argusoft-owned PRs are never merge-eligible for an agent
# ---------------------------------------------------------------------------
foreign_pr() {
  local dir="$1" author="$2" ref="$3"
  pr_view "${dir}" 'MERGEABLE'
  jq --arg a "${author}" --arg r "${ref}" '. + {author: {login: $a}, headRefName: $r}' \
    "${dir}/pr_view.json" >"${dir}/pr_view.tmp" && mv "${dir}/pr_view.tmp" "${dir}/pr_view.json"
  checkruns "${dir}" "${HEALTHY_RUNS}"
  workflowruns "${dir}" '[]'
  changed_files "${dir}" 'docs/README.md'
  base_compare "${dir}" 0 ''
}

d="$(new_fixture_dir)"; foreign_pr "${d}" 'anurag-seth' 'anurag/eng-1-x'; run_gate "${d}"
check 'ENG-2116: a green PR authored by Anurag is FOREIGN_OWNER, never PASS' 5 'VERDICT: FOREIGN_OWNER'
d="$(new_fixture_dir)"; foreign_pr "${d}" 'mananv-argusoft' 'eng-1575-meta-action-families'; run_gate "${d}"
check 'ENG-2116: a PR authored by Manan on an unprefixed branch is FOREIGN_OWNER' 5 "author 'mananv-argusoft'"
d="$(new_fixture_dir)"; foreign_pr "${d}" 'harshmoney123' 'manan/eng-9-fix'; run_gate "${d}"
check 'ENG-2116: an agent-pushed PR on a manan/ branch is still FOREIGN_OWNER' 5 "head branch 'manan/eng-9-fix'"
d="$(new_fixture_dir)"; foreign_pr "${d}" 'harshmoney123' 'swarm/eng-2116-x'; run_gate "${d}"
check 'ENG-2116: a swarm-owned green PR is not FOREIGN_OWNER' 0 'VERDICT: PASS'
d="$(new_fixture_dir)"; foreign_pr "${d}" 'harshmoney123' 'mananx/eng-1'; run_gate "${d}"
check 'ENG-2116: prefix match is exact (mananx/ is not manan/)' 0 'VERDICT: PASS'
d="$(new_fixture_dir)"; foreign_pr "${d}" 'anurag-seth' 'anurag/eng-1-x'; MERGE_EVIDENCE_DIRECTING_LOGIN='anurag-seth' run_gate "${d}"
check 'ENG-2116 opt2: Anurag directing a merge of his own green PR PASSes' 0 'VERDICT: PASS'
d="$(new_fixture_dir)"; foreign_pr "${d}" 'anurag-seth' 'anurag/eng-1-x'; MERGE_EVIDENCE_DIRECTING_LOGIN='mananv-argusoft' run_gate "${d}"
check 'ENG-2116 opt2: Manan cannot direct a merge of Anurag PR' 5 'VERDICT: FOREIGN_OWNER'
d="$(new_fixture_dir)"; foreign_pr "${d}" 'harshmoney123' 'anurag/eng-1-x'; MERGE_EVIDENCE_DIRECTING_LOGIN='anurag-seth' run_gate "${d}"
check 'ENG-2116 opt2: author must match, branch prefix alone is not enough' 5 'VERDICT: FOREIGN_OWNER'

# ---------------------------------------------------------------------------
# ENG-2944 — an Opslane 0s carry-forward failure is named, and still blocks
# ---------------------------------------------------------------------------
opslane_done() { # $1 conclusion, $2 started_at, $3 completed_at, $4 title
  printf '{"id":777,"details_url":"https://opslane.example/r/777","name":"Opslane","app":{"slug":"opslane"},"status":"completed","conclusion":"%s","started_at":"%s","completed_at":"%s","output":{"title":"%s"}}' "$1" "$2" "$3" "${4:-Opslane found 1 risk}"
}
check_absent() { # $1 desc, $2 substring that must NOT appear
  TESTS_RUN=$((TESTS_RUN + 1))
  if grep -qF "$2" <<<"${LAST_OUTPUT}"; then
    TESTS_FAILED=$((TESTS_FAILED + 1))
    printf 'FAIL  %s\n      output unexpectedly contained: %s\n' "$1" "$2"
    return
  fi
  printf 'ok    %s\n' "$1"
}

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_done failure 2026-11-11T10:00:00Z 2026-11-11T10:00:00Z)"'
]'
run_gate "${d}"
check 'ENG-2944: 0s Opslane failure still blocks as a failure' 1 'Opslane (failure)'
check 'ENG-2944: 0s Opslane failure is named as a carry-forward' 1 'OPSLANE_CARRY_FORWARD: 777 https://opslane.example/r/777'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_done failure 2026-11-11T10:00:00Z 2026-11-11T10:07:30Z)"'
]'
run_gate "${d}"
check 'ENG-2944: a real-duration Opslane failure blocks as today' 1 'Opslane (failure)'
check_absent 'ENG-2944: a real-duration Opslane failure gets no carry-forward line' 'OPSLANE_CARRY_FORWARD'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_done neutral 2026-11-11T10:00:00Z 2026-11-11T10:00:00Z 'Nothing Opslane can verify here')"'
]'
run_gate "${d}"
check 'ENG-2944: a 0s abstention neutral still passes' 0 'VERDICT: PASS'
check_absent 'ENG-2944: an abstention neutral gets no carry-forward line' 'OPSLANE_CARRY_FORWARD'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"Detect changed projects","status":"completed","conclusion":"success"},
  '"$(opslane_live 2026-11-11T08:00:00Z)"'
]'
MERGE_EVIDENCE_NOW="$(date -u -d 2026-11-11T10:00:00Z +%s)" run_gate "${d}"
check 'ENG-2944: a hung Opslane run is still dropped (pass 5 unchanged)' 0 'VERDICT: PASS'
check_absent 'ENG-2944: a hung Opslane run gets no carry-forward line' 'OPSLANE_CARRY_FORWARD'

# ---------------------------------------------------------------------------
# ENG-3481 — the draft discriminator default is per repository
# ---------------------------------------------------------------------------
#
# The portal's tests.yml has no `Detect changed projects` job, so the single
# global default returned NO_EVIDENCE for every portal PR. Its draft-only job is
# `static-checks` (`if: github.event.pull_request.draft == false`, no `needs`,
# no path filter). The fixture is the job set of
# agentweb-customer-portal#1364 at b13376c1a, trimmed.

PORTAL_REPO='AgentWebPro/agentweb-customer-portal'

PORTAL_HEALTHY_RUNS='[
  {"name":"static-checks","status":"completed","conclusion":"success"},
  {"name":"test-shards (1)","status":"completed","conclusion":"success"},
  {"name":"test-shards (2)","status":"completed","conclusion":"success"},
  {"name":"test-build","status":"completed","conclusion":"success"},
  {"name":"CI script tests","status":"completed","conclusion":"success"},
  {"name":"Suite ran against this head","status":"completed","conclusion":"success"},
  {"name":"CodeRabbit","status":"completed","conclusion":"success"}
]'

PORTAL_DRAFT_RUN_RUNS='[
  {"name":"static-checks","status":"completed","conclusion":"skipped"},
  {"name":"test-shards","status":"completed","conclusion":"skipped"},
  {"name":"test-build","status":"completed","conclusion":"skipped"},
  {"name":"CI script tests","status":"completed","conclusion":"skipped"}
]'

# run_gate_repo <dir> <repo> [NAME=value ...] — the gate with no discriminator
# override unless one is passed, so the default under test is what decides.
run_gate_repo() {
  local dir="$1" repo="$2"
  shift 2
  LAST_OUTPUT="$(env -u MERGE_EVIDENCE_DRAFT_JOB -u MERGE_EVIDENCE_BACKEND_JOBS "$@" \
    MERGE_EVIDENCE_MOCK_DIR="${dir}" REPO="${repo}" PR_NUMBER='1364' GH_TOKEN='mock' \
    bash "${GATE_SCRIPT}" 2>&1)"
  LAST_EXIT=$?
}

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_HEALTHY_RUNS}"
changed_files "${d}" 'src/pages/Settings.tsx'
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-3481: a ready portal PR with a full green run passes with no override' 0 'VERDICT: PASS'

# GitHub repo names are case-insensitive; a lowercased REPO is the same repo.
run_gate_repo "${d}" 'agentwebpro/agentweb-customer-portal'
check 'ENG-3481: the portal default does not depend on the case of REPO' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE' true
checkruns "${d}" "${PORTAL_DRAFT_RUN_RUNS}"
changed_files "${d}" 'src/pages/Settings.tsx'
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-3481: a draft portal PR is NO_EVIDENCE and names the portal discriminator' 3 "'static-checks'"

# Ready-flipped, but the only run at the head is the draft-time one.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_DRAFT_RUN_RUNS}"
changed_files "${d}" 'src/pages/Settings.tsx'
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-3481: a portal head whose draft-gated jobs all skipped is NO_EVIDENCE' 3 "'static-checks' is skipped"

# The #1184 shape: a handful of check-runs, none of them the discriminator.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" '[
  {"name":"CodeRabbit","status":"completed","conclusion":"success"},
  {"name":"Vercel","status":"completed","conclusion":"success"}
]'
changed_files "${d}" 'src/pages/Settings.tsx'
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-3481: a portal head with no discriminator run is NO_EVIDENCE' 3 "'static-checks' is not present"

# A portal-shaped run does not become evidence for agentweb: that default is
# unchanged and still fails closed on its own job being absent.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_HEALTHY_RUNS}"
changed_files "${d}" 'partner-portal/src/App.tsx'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3481: agentweb still requires Detect changed projects' 3 "'Detect changed projects' is not present"

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
changed_files "${d}" 'partner-portal/src/App.tsx'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3481: the agentweb default still passes a healthy agentweb run' 0 'VERDICT: PASS'

# An explicit override outranks the per-repo default, in both directions.
d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_HEALTHY_RUNS}"
changed_files "${d}" 'src/pages/Settings.tsx'
run_gate_repo "${d}" "${PORTAL_REPO}" MERGE_EVIDENCE_DRAFT_JOB='Renamed job'
check 'ENG-3481: MERGE_EVIDENCE_DRAFT_JOB overrides the portal default and fails closed' 3 "'Renamed job' is not present"

# ---------------------------------------------------------------------------
# ENG-3587 — the required build job default is per repository
# ---------------------------------------------------------------------------
#
# agentweb-customer-portal#1381 changed only .github/workflows/tests.yml. That
# path needs a build job to have passed, and the portal has no `Backend build`.

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_HEALTHY_RUNS}"
changed_files "${d}" '.github/workflows/tests.yml'
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-3587: a green portal PR that edits tests.yml passes with no override' 0 'VERDICT: PASS'

run_gate_repo "${d}" "${PORTAL_REPO}" MERGE_EVIDENCE_BACKEND_JOBS='Renamed build'
check 'ENG-3587: MERGE_EVIDENCE_BACKEND_JOBS overrides the portal default and fails closed' 3 'Renamed build (ABSENT)'

for state in skipped cancelled; do
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  checkruns "${d}" "$(printf '%s' "${PORTAL_HEALTHY_RUNS}" | jq --arg s "${state}" 'map(if .name == "test-build" then .conclusion = $s else . end)')"
  changed_files "${d}" '.github/workflows/tests.yml'
  run_gate_repo "${d}" "${PORTAL_REPO}"
  check "ENG-3587: a portal test-build that was ${state} is NO_EVIDENCE" 3 "test-build (${state})"
done

# `test-build` is not evidence for agentweb, and an unknown repo gets the
# agentweb default.
for repo in 'AgentWebPro/agentweb' 'AgentWebPro/some-other-repo'; do
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  checkruns "${d}" '[
    {"name":"Detect changed projects","status":"completed","conclusion":"success"},
    {"name":"test-build","status":"completed","conclusion":"success"}
  ]'
  changed_files "${d}" '.github/workflows/tests.yml'
  run_gate_repo "${d}" "${repo}"
  check "ENG-3587: ${repo} still needs Backend build" 3 'Backend build (ABSENT)'
done

# ---------------------------------------------------------------------------
# ENG-837 — a PR does not merge onto a main whose last deploy failed
# ---------------------------------------------------------------------------

# deploy_run <id> <status> <conclusion> <commit>
deploy_run() {
  printf '{"databaseId":%s,"status":"%s","conclusion":"%s","url":"https://example.test/runs/%s","headSha":"%s"}' "$1" "$2" "$3" "$1" "$4"
}
# deploys <dir> <newest-first runs, comma separated>; main is c3, c2, c1
deploys() {
  printf '[%s]\n' "$2" >"$1/runlist.json"
  printf 'c3\nc2\nc1\n' >"$1/trunk_commits"
}
trunk_case_pr() {
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE' false OPEN "${HEAD}" CLEAN "${1:-main}"
  checkruns "${d}" "${HEALTHY_RUNS}"
}

trunk_case_pr
deploys "${d}" "$(deploy_run 32 completed failure c3),$(deploy_run 31 completed success c2)"
run_gate "${d}"
check 'ENG-837: a green PR is refused when the last deploy of main failed' 6 'VERDICT: TRUNK_BROKEN'
check 'ENG-837: the refusal names the failed run' 6 'https://example.test/runs/32'

MERGE_EVIDENCE_TRUNK_OVERRIDE_REASON='reverts the change that broke the deploy' run_gate "${d}"
check 'ENG-837: a stated reason lets the fix through' 0 'VERDICT: PASS'
check 'ENG-837: and the reason is printed' 0 'OVERRIDDEN: the deploy check on main did not pass'
check 'ENG-837: with its text' 0 'reverts the change that broke the deploy'

for conclusion in timed_out startup_failure; do
  trunk_case_pr
  deploys "${d}" "$(deploy_run 32 completed "${conclusion}" c3)"
  run_gate "${d}"
  check "ENG-837: a deploy that ended ${conclusion} counts as failed" 6 'TRUNK_BROKEN'
done

# The usual state right after a merge: the newest deploy runs, the one before it
# was replaced in the queue, an older one shipped.
trunk_case_pr
deploys "${d}" "$(deploy_run 33 in_progress '' c3),$(deploy_run 32 completed cancelled c2),$(deploy_run 31 completed success c1)"
run_gate "${d}"
check 'ENG-837: a running or replaced deploy does not hold a merge' 0 'the last deploy of main that finished did not fail: https://example.test/runs/31'

trunk_case_pr
deploys "${d}" "$(deploy_run 33 in_progress '' c3),$(deploy_run 32 completed cancelled c2),$(deploy_run 31 completed failure c1)"
run_gate "${d}"
check 'ENG-837: a running or replaced deploy does not hide an older failure' 6 'https://example.test/runs/31'

# Re-running an old good deploy makes it the newest run, not the newest commit.
trunk_case_pr
deploys "${d}" "$(deploy_run 31 completed success c1),$(deploy_run 32 completed failure c3)"
run_gate "${d}"
check 'ENG-837: a re-run of an older commit does not hide a newer failure' 6 'https://example.test/runs/32'

trunk_case_pr
deploys "${d}" "$(deploy_run 33 completed success c3),$(deploy_run 32 completed failure c2)"
run_gate "${d}"
check 'ENG-837: a later good deploy clears the failure' 0 'VERDICT: PASS'

# Not being able to read the deploy history is an error, never a pass.
for missing in runlist_exit trunk_commits_exit; do
  trunk_case_pr
  echo 1 >"${d}/${missing}"
  run_gate "${d}"
  check "ENG-837: ${missing} is an ERROR" 4 'could not tell whether the last deploy of main failed'
done
trunk_case_pr
deploys "${d}" ''
run_gate "${d}"
check 'ENG-837: no finished deploy at all is an ERROR' 4 'could not tell'

# The PR's own problem is reported first.
trunk_case_pr
pr_view "${d}" 'MERGEABLE' true
deploys "${d}" "$(deploy_run 32 completed failure c3)"
run_gate "${d}"
check 'ENG-837: a draft still hears that it is a draft' 3 'is a draft'

trunk_case_pr 'release-x'
deploys "${d}" "$(deploy_run 32 completed failure c3)"
run_gate "${d}"
check 'ENG-837: a PR into another branch is not held by main' 0 'deploy state NOT checked'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${PORTAL_HEALTHY_RUNS}"
changed_files "${d}" 'src/pages/Settings.tsx'
deploys "${d}" "$(deploy_run 32 completed failure c3)"
run_gate_repo "${d}" "${PORTAL_REPO}"
check 'ENG-837: the portal is held by its own failed deploy' 6 'TRUNK_BROKEN'
LAST_OUTPUT="$(cat "${d}/runlist_args")" LAST_EXIT=0
check 'ENG-837: and its own workflow name is asked for' 0 'workflow Deploy to AWS Elastic Beanstalk'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
deploys "${d}" "$(deploy_run 32 completed failure c3)"
run_gate_repo "${d}" 'AgentWebPro/some-other-repo'
check 'ENG-837: a repo with no known deploy workflow passes and says so' 0 'NOT checked: no deploy workflow is known'

# ---------------------------------------------------------------------------
# ENG-3493 — a draft-time run can have the higher check-suite id
# ---------------------------------------------------------------------------
#
# agentweb#4650 at b7d8dbcf9, trimmed: a push to the draft and the ready flip
# started two Build runs in the same second. Both completed, so neither is
# superseded, and the draft-time run (all skipped) got the higher suite id.

# race_runs <discriminator conclusion> <backend build conclusion> of the ready run
race_runs() {
  printf '[
    {"id":157186829022,"app":{"id":15368},"check_suite":{"id":137576182381},"name":"Backend build","status":"completed","conclusion":"skipped"},
    {"id":157186827775,"app":{"id":15368},"check_suite":{"id":137576182381},"name":"Detect changed projects","status":"completed","conclusion":"skipped"},
    {"id":157186979641,"app":{"id":15368},"check_suite":{"id":137576179751},"name":"Backend build","status":"completed","conclusion":"%s"},
    {"id":157186819799,"app":{"id":15368},"check_suite":{"id":137576179751},"name":"Detect changed projects","status":"completed","conclusion":"%s"},
    {"id":157186822423,"app":{"id":15368},"check_suite":{"id":137576182184},"name":"dev.md fragment guard","status":"completed","conclusion":"success"}
  ]' "$2" "$1"
}

RACE_WFRUNS='[
  {"id":50920214342,"workflow_id":191827888,"run_number":9001,"run_attempt":1,"status":"completed","conclusion":"success","check_suite_id":137576179751},
  {"id":50920215386,"workflow_id":191827888,"run_number":9002,"run_attempt":1,"status":"completed","conclusion":"skipped","check_suite_id":137576182381}
]'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "$(race_runs success success)"
workflowruns "${d}" "${RACE_WFRUNS}"
changed_files "${d}" 'backend/src/__tests__/eng3372.zomaErrorPageBoundary.test.ts'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3493: a newer draft-time run does not hide a green ready run' 0 'VERDICT: PASS'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "$(race_runs success failure)"
workflowruns "${d}" "${RACE_WFRUNS}"
changed_files "${d}" 'backend/src/index.ts'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3493: a failed ready run behind a newer draft-time run is FAIL' 1 'Backend build (failure)'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "$(race_runs cancelled skipped)"
workflowruns "${d}" "${RACE_WFRUNS}"
changed_files "${d}" 'backend/src/index.ts'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3493: a cancelled ready discriminator is still NO_EVIDENCE' 3 'was CANCELLED'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "$(race_runs skipped skipped)"
workflowruns "${d}" "${RACE_WFRUNS}"
changed_files "${d}" 'backend/src/index.ts'
run_gate_repo "${d}" 'AgentWebPro/agentweb'
check 'ENG-3493: two draft-time runs and no real one is NO_EVIDENCE' 3 'is a draft-time run'

# ---------------------------------------------------------------------------
# ENG-3522 — a QA Fail comment blocks the merge
# ---------------------------------------------------------------------------

# qa_comment <created_at> <author_association> <body>
qa_comment() {
  jq -nc --arg at "$1" --arg who "$2" --arg body "$3" \
    '{created_at: $at, author_association: $who, body: $body, html_url: ("https://example.test/c/" + $at)}'
}

# qa_case <description> <expected exit> <expected output> <comments.json body>
qa_case() {
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  checkruns "${d}" "${HEALTHY_RUNS}"
  printf '%s' "$4" >"${d}/comments.json"
  run_gate "${d}"
  check "ENG-3522: $1" "$2" "$3"
}

FAIL_1="$(qa_comment 2026-12-22T08:22:03Z MEMBER 'QA: Fail — two people get no link')"
PASS_2="$(qa_comment 2026-12-22T09:00:00Z MEMBER 'QA: Pass — backend-only')"

qa_case 'a green PR whose newest QA verdict is Fail is FAIL and links it' 1 'https://example.test/c/2026-12-22T08:22:03Z' "[${FAIL_1}]"
qa_case 'a bold verdict is read too' 1 'VERDICT: FAIL' "[$(qa_comment 2026-12-22T08:22:03Z MEMBER '**QA: Fail** — broken')]"
qa_case 'a later Pass clears the Fail' 0 'VERDICT: PASS' "[${FAIL_1},${PASS_2}]"
qa_case 'a Fail on the second page is newer than a Pass on the first' 1 'VERDICT: FAIL' "[$(qa_comment 2026-12-22T07:00:00Z MEMBER 'QA: Pass')][${FAIL_1}]"
qa_case '"QA: Running" after a Fail is not a verdict' 1 'VERDICT: FAIL' "[${FAIL_1},$(qa_comment 2026-12-22T09:00:00Z MEMBER 'QA: Running smoke test')]"
qa_case 'a Fail from someone without repo access is ignored' 0 'VERDICT: PASS' "[$(qa_comment 2026-12-22T08:22:03Z NONE 'QA: Fail')]"
qa_case 'text that only mentions a QA Fail is ignored' 0 'VERDICT: PASS' "[$(qa_comment 2026-12-22T08:22:03Z MEMBER 'Fixed the QA: Fail above')]"
qa_case 'a Block is named and does not stop the merge' 0 'NOT blocking: the newest QA verdict is Block' "[$(qa_comment 2026-12-22T08:22:03Z MEMBER 'QA: Block — no preview')]"
qa_case 'an unparseable comment list is ERROR, never PASS' 4 'VERDICT: ERROR' '{"message":"Bad credentials"}'

d="$(new_fixture_dir)"
pr_view "${d}" 'MERGEABLE'
checkruns "${d}" "${HEALTHY_RUNS}"
echo 1 >"${d}/comments_exit"
run_gate "${d}"
check 'ENG-3522: unreadable comments are ERROR, never PASS' 4 'a QA Fail cannot be ruled out'

# ---------------------------------------------------------------------------
# ENG-3604 — Opslane skipped this head, but failed an earlier one
# ---------------------------------------------------------------------------

SKIPPED="Opslane didn't verify this commit"

# opslane_comment <updated_at> <text>; the texts below are cut from real comments
opslane_comment() {
  jq -nc --arg at "$1" --arg body "$2" \
    '{user: {login: "opslane[bot]"}, author_association: "NONE", created_at: "2026-12-23T17:00:00Z", updated_at: $at, body: ("<!-- opslane-verify:run=1 sha=abc1234 -->\n" + $body), html_url: ("https://example.test/o/" + $at)}'
}
# skip_case <description> <expected exit> <expected output> <comments> [title at head] [labels]
skip_case() {
  d="$(new_fixture_dir)"
  pr_view "${d}" 'MERGEABLE'
  jq --argjson l "${6:-[]}" '.labels = $l' "${d}/pr_view.json" >"${d}/v" && mv "${d}/v" "${d}/pr_view.json"
  checkruns "${d}" '[
    {"name":"Detect changed projects","status":"completed","conclusion":"success"},
    {"name":"Backend build","status":"completed","conclusion":"success"},
    '"$(opslane_run neutral "${5:-${SKIPPED}}")"'
  ]'
  printf '%s' "$4" >"${d}/comments.json"
  run_gate "${d}"
  check "ENG-3604: $1" "$2" "$3"
}
OLD_FAIL=$'\n\n---\n\n<sub>The review of `d3cd489`:</sub>\n\n## ❌ 2 problems to fix'
O_FAIL="$(opslane_comment 2026-12-23T17:10:00Z $'\n## ❌ 2 problems to fix\n\n7 tests')"
O_STILL="$(opslane_comment 2026-12-23T17:20:00Z $'### Re-checked `ab596c2` after your push: 0 of 1 problem fixed\n\n- ❌ Still failing: [P1] Catalog list comes back empty'"${OLD_FAIL}")"
O_FIXED="$(opslane_comment 2026-12-23T17:30:00Z $'### Re-checked `020bce1` after your push: 2 of 2 problems fixed\n\n- ✅ Fixed: [P1] The guide'"${OLD_FAIL}")"
O_P2="$(opslane_comment 2026-12-23T17:30:00Z $'\n## ⚠️ 1 problem worth a look')"
O_GOOD="$(opslane_comment 2026-12-23T17:30:00Z $'\n## ✅ All looks good')"

skip_case 'a skipped head after a failed review is FAIL and links it' 1 'https://example.test/o/2026-12-23T17:10:00Z' "[${O_FAIL}]"
skip_case 'a re-check that still fails a P1 is FAIL' 1 'VERDICT: FAIL' "[${O_STILL}]"
skip_case 'a re-check that fixed everything passes, with the old review below it' 0 'VERDICT: PASS' "[${O_FIXED}]"
skip_case 'a P2-only review passes' 0 'VERDICT: PASS' "[${O_P2}]"
skip_case 'a newer good review clears an older failed one' 0 'VERDICT: PASS' "[${O_GOOD},${O_FAIL}]"
skip_case 'no Opslane review at all passes' 0 'VERDICT: PASS' '[]'
skip_case '"nothing to verify" is an answer about this head, not a skip' 0 'VERDICT: PASS' "[${O_FAIL}]" 'Nothing to verify in this PR'
skip_case 'a head Opslane did not finish, after a failed review, is FAIL (ENG-3627)' 1 'https://example.test/o/2026-12-23T17:10:00Z' "[${O_FAIL}]" "Opslane didn't finish verifying this commit"
skip_case 'opslane:merge-anyway clears the hold' 0 'VERDICT: PASS' "[${O_FAIL}]" "Opslane didn't verify this commit" '[{"name":"opslane:merge-anyway"}]'
# QA on #4775: these headings are real (#4617, #4630, #4533) and hold no test result.
for heading in "We couldn't test this push" "We couldn't verify this push" 'Not enough to verify this PR'; do
  O_NONE="$(opslane_comment 2026-12-23T17:40:00Z $'\n## ⚪ '"${heading}")"
  skip_case "'${heading}' with no earlier review passes" 0 'VERDICT: PASS' "[${O_NONE}]"
  skip_case "'${heading}' after a failed review is FAIL and links that review" 1 'https://example.test/o/2026-12-23T17:10:00Z' "[${O_FAIL},${O_NONE}]"
done
skip_case 'a comment in an unknown form is ERROR, never PASS' 4 'a form this gate does not know' "[$(opslane_comment 2026-12-23T17:30:00Z 'Something new')]"

printf '\n%s tests, %s failed\n' "${TESTS_RUN}" "${TESTS_FAILED}"
[ "${TESTS_FAILED}" -eq 0 ]
