#!/usr/bin/env bash
#
# ENG-2359: set or restore per-run env overrides on the BACKEND STAGING
# Elastic Beanstalk environment, so post-merge verifiers can exercise
# kill-switch / ceiling paths (e.g. ENG-2353) without touching production.
#
# Usage:
#   EB_ENVIRONMENT_NAME=<staging env> bash .github/scripts/staging-env-override.sh set KEY=VALUE [KEY=VALUE ...]
#   EB_ENVIRONMENT_NAME=<staging env> bash .github/scripts/staging-env-override.sh restore KEY [KEY ...]
#   EB_ENVIRONMENT_NAME=<staging env> bash .github/scripts/staging-env-override.sh show
#
# Safety:
#   - Runs only when EB_ENVIRONMENT_NAME is exactly the backend staging
#     environment name. Production is refused by exact name, and so is every
#     other name (ENG-3087; a substring test used to refuse real staging).
#   - Only keys in ALLOWED_KEYS may be set or removed (no secrets, no infra).
#   - `restore` REMOVES the override so the code default applies again.
#   - Each set/restore waits for the env to return to Ready (EB restarts the
#     app server when env properties change).
#
# AWS_CMD may be overridden (tests inject a fake).

set -euo pipefail

AWS_CMD="${AWS_CMD:-aws}"
AWS_REGION="${AWS_REGION:-us-west-2}"
# An environment-property update on staging has taken 22 minutes.
WAIT_TIMEOUT_SECONDS="${WAIT_TIMEOUT_SECONDS:-2400}"
WAIT_INTERVAL_SECONDS="${WAIT_INTERVAL_SECONDS:-15}"
NAMESPACE="aws:elasticbeanstalk:application:environment"

ALLOWED_KEYS=(
  LEAD_MAGNET_EXECUTE_DISABLED
  LEAD_MAGNET_MAX_EXECUTIONS_PER_DAY
)

die() { echo "staging-env-override: $*" >&2; exit 2; }

is_allowed() {
  local k="$1" a
  for a in "${ALLOWED_KEYS[@]}"; do [[ "$k" == "$a" ]] && return 0; done
  return 1
}

# ENG-3087: the environment is matched by exact name. These are constants on
# purpose: no caller-supplied variable can widen the guard. If an environment is
# renamed, change the name here and in staging-env-override.test.sh.
#   staging    = `staging` environment variable EB_BACKEND_STAGING_ENVIRONMENT_NAME
#   production = `prod` environment variable EB_BACKEND_ENVIRONMENT_NAME
readonly STAGING_ENVIRONMENT_NAME="Agentweb-backend-env-1"
readonly PRODUCTION_ENVIRONMENT_NAME="Agentweb-backend-env-prod-3"

ENV_NAME="${EB_ENVIRONMENT_NAME:-}"
[[ -n "$ENV_NAME" ]] || die "EB_ENVIRONMENT_NAME is required"
[[ "$ENV_NAME" != "$PRODUCTION_ENVIRONMENT_NAME" ]] || die "refusing the production environment '$ENV_NAME'"
[[ "$ENV_NAME" == "$STAGING_ENVIRONMENT_NAME" ]] \
  || die "refusing '$ENV_NAME': the only environment this script touches is '$STAGING_ENVIRONMENT_NAME'"

wait_ready() {
  local deadline=$(( SECONDS + WAIT_TIMEOUT_SECONDS )) status
  while :; do
    status="$("$AWS_CMD" elasticbeanstalk describe-environments --region "$AWS_REGION" \
      --environment-names "$ENV_NAME" --query 'Environments[0].Status' --output text)"
    [[ "$status" == "Ready" ]] && return 0
    (( SECONDS >= deadline )) && die "timed out waiting for Ready (last: $status)${1:+; $1}"
    sleep "$WAIT_INTERVAL_SECONDS"
  done
}

cmd="${1:-}"; shift || true
case "$cmd" in
  set)
    [[ $# -gt 0 ]] || die "set needs KEY=VALUE"
    opts=()
    for kv in "$@"; do
      [[ "$kv" == *=* ]] || die "bad assignment '$kv'"
      key="${kv%%=*}"; val="${kv#*=}"
      is_allowed "$key" || die "key '$key' is not in the override allowlist"
      [[ "$val" != *,* ]] || die "value for '$key' must not contain commas"
      opts+=("Namespace=${NAMESPACE},OptionName=${key},Value=${val}")
    done
    wait_ready
    "$AWS_CMD" elasticbeanstalk update-environment --region "$AWS_REGION" \
      --environment-name "$ENV_NAME" --option-settings "${opts[@]}" >/dev/null
    wait_ready "the override was sent and stays on until you run: restore ${*%%=*}"
    echo "set on $ENV_NAME: $*"
    ;;
  restore)
    [[ $# -gt 0 ]] || die "restore needs KEY"
    opts=()
    for key in "$@"; do
      is_allowed "$key" || die "key '$key' is not in the override allowlist"
      opts+=("Namespace=${NAMESPACE},OptionName=${key}")
    done
    wait_ready
    "$AWS_CMD" elasticbeanstalk update-environment --region "$AWS_REGION" \
      --environment-name "$ENV_NAME" --options-to-remove "${opts[@]}" >/dev/null
    wait_ready "the removal was sent; confirm it with: show"
    echo "restored on $ENV_NAME: $*"
    ;;
  show)
    "$AWS_CMD" elasticbeanstalk describe-configuration-settings --region "$AWS_REGION" \
      --application-name "${EB_APPLICATION_NAME:?EB_APPLICATION_NAME is required for show}" \
      --environment-name "$ENV_NAME" \
      --query "ConfigurationSettings[0].OptionSettings[?Namespace=='${NAMESPACE}' && starts_with(OptionName, 'LEAD_MAGNET_')].[OptionName,Value]" \
      --output text
    ;;
  *) die "usage: set KEY=VALUE... | restore KEY... | show" ;;
esac
