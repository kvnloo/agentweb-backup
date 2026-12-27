#!/usr/bin/env bash
#
# Send the deploy-failure alert for a failed Deploy run that did not send its
# own (ENG-865).
#
# deploy.yml's `notify-deploy-failure` job covers a deploy that fails. It cannot
# cover GitHub losing the run: on 2026-11-29 run 46217555022 died with "GitHub
# Actions has encountered an internal error when running your job", the run was
# closed as failed, and the jobs after the deploy were never created. Nothing
# inside that run can report it, so .github/workflows/deploy-alert-backstop.yml
# runs this after every failed Deploy run.
#
# Silent when the run's own alert was delivered, and when no deploy job failed
# (the same rule as deploy.yml). An unreadable job list exits non-zero.
#
# Environment: everything deploy-failure-alert.sh takes, except the *_RESULT
# values, which are read from the run here.

set -euo pipefail

: "${REPO:?}" "${RUN_ID:?}" "${RUN_ATTEMPT:?}"

jobs="$(gh api "repos/${REPO}/actions/runs/${RUN_ID}/attempts/${RUN_ATTEMPT}/jobs?per_page=100")"

# Fails on a body with no job list, so a bad answer is never read as "no failure".
conclusion_of() {
  jq -er --arg name "$1" \
    'if (.jobs | type) == "array" then ([.jobs[] | select(.name == $name) | .conclusion][0] // "absent") else error("no job list") end' \
    <<<"${jobs}"
}

alert="$(conclusion_of 'Alert on production deploy failure')"
BACKEND_RESULT="$(conclusion_of 'Backend deploy to production')"
PARTNER_RESULT="$(conclusion_of 'Partner portal deploy to production')"
export BACKEND_RESULT PARTNER_RESULT

echo "[deploy-alert-backstop] run ${RUN_ID}: backend=${BACKEND_RESULT} partner=${PARTNER_RESULT} alert=${alert}"

if [ "${alert}" = 'success' ]; then
  echo '[deploy-alert-backstop] The run sent its own alert.'
  exit 0
fi

case " ${BACKEND_RESULT} ${PARTNER_RESULT} " in
  *' failure '* | *' cancelled '* | *' timed_out '*) ;;
  *)
    echo '[deploy-alert-backstop] No deploy job failed.'
    exit 0
    ;;
esac

exec bash "$(dirname "${BASH_SOURCE[0]}")/deploy-failure-alert.sh"
