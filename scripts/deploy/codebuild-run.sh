#!/usr/bin/env bash
#
# CodeBuild deploy runner entry point, called by buildspec-deploy.yml.
#
#   scripts/deploy/codebuild-run.sh preflight   # validate inputs + diff-first gate
#   scripts/deploy/codebuild-run.sh emulation   # register arm64 emulation for Docker bundling
#   scripts/deploy/codebuild-run.sh run         # cdk diff every stack, then deploy if MODE=deploy
#   scripts/deploy/codebuild-run.sh summary     # sanitized summary for CloudWatch
#   scripts/deploy/codebuild-run.sh normalize-stacks <STACKS>   # print the ordered stack list
#
# Inputs (build env): PROFILE, STACKS, MODE (diff|deploy), GIT_REF, DIFF_BUILD_ID,
# plus RUNNER_PROFILE / RUNNER_PROJECT_NAME baked into the project by
# server/lib/deploy-runner/deploy-runner-stack.ts.
#
# Every deploy goes through ./scripts/deploy.sh. A deploy build always re-runs
# cdk diff first and only deploys the exact Lambda bundles it just diffed.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="${EDFORGE_RUNNER_STATE_DIR:-/tmp/edforge-runner}"
LOG_DIR="$STATE_DIR/logs"
REDACT_VALUES="$STATE_DIR/redact-values"
RESULTS="$STATE_DIR/results"

ALLOWED_STACKS=(
  shared-infra-stack
  tenant-template-stack-basic
  analytics-stack
  controlplane-stack
  core-appplane-stack
)

fail() {
  echo "FATAL: $*" >&2
  exit 2
}

# Expands presets/aliases, validates against the allowlist, de-duplicates
# while keeping order. Prints one stack per line.
normalize_stacks() {
  local raw="${1:-}" token expanded=() seen=" " out=()
  [[ -n "$raw" ]] || fail "STACKS is empty"
  [[ "$raw" =~ ^[a-z0-9,-]+$ ]] || fail "STACKS may only contain a-z, 0-9, '-' and ','"
  IFS=',' read -r -a tokens <<< "$raw"
  for token in "${tokens[@]}"; do
    case "$token" in
      "") ;;
      all-basic-ordered) expanded+=(shared-infra-stack tenant-template-stack-basic) ;;
      identity|academics|finance|tenant-basic) expanded+=(tenant-template-stack-basic) ;;
      *) expanded+=("$token") ;;
    esac
  done
  for token in "${expanded[@]}"; do
    local ok="false" s
    for s in "${ALLOWED_STACKS[@]}"; do [[ "$token" == "$s" ]] && ok="true"; done
    [[ "$ok" == "true" ]] || fail "stack '$token' is not in the runner allowlist (${ALLOWED_STACKS[*]})"
    if [[ "$seen" != *" $token "* ]]; then
      out+=("$token")
      seen+="$token "
    fi
  done
  [[ ${#out[@]} -gt 0 ]] || fail "STACKS resolved to nothing"
  printf '%s\n' "${out[@]}"
}

stacks_csv() {
  normalize_stacks "$1" | paste -sd, -
}

check_common_inputs() {
  [[ -n "${RUNNER_PROFILE:-}" ]] || fail "RUNNER_PROFILE is not set on the project"
  [[ -n "${PROFILE:-}" ]] || fail "PROFILE is required"
  [[ "$PROFILE" == "$RUNNER_PROFILE" ]] || fail "PROFILE '$PROFILE' does not match this runner's profile '$RUNNER_PROFILE'"
  case "${MODE:-}" in
    diff|deploy) ;;
    *) fail "MODE must be 'diff' or 'deploy' (got '${MODE:-}')" ;;
  esac
}

# A deploy build must point at a SUCCEEDED diff build of this project for the
# same commit, profile and stack list.
check_diff_first_gate() {
  [[ -n "${DIFF_BUILD_ID:-}" ]] || fail "MODE=deploy requires DIFF_BUILD_ID (a succeeded MODE=diff build)"
  [[ "$DIFF_BUILD_ID" =~ ^[A-Za-z0-9._-]+:[A-Za-z0-9-]+$ ]] || fail "DIFF_BUILD_ID is malformed"
  local resolved="${CODEBUILD_RESOLVED_SOURCE_VERSION:-}"
  [[ -n "$resolved" ]] || fail "CODEBUILD_RESOLVED_SOURCE_VERSION is not set"

  local json fields
  json="$(aws codebuild batch-get-builds --ids "$DIFF_BUILD_ID" --output json)"
  fields="$(printf '%s' "$json" | python3 -c '
import json, sys
builds = json.load(sys.stdin).get("builds", [])
if len(builds) != 1:
    sys.exit("diff build not found")
b = builds[0]
env = {v["name"]: v.get("value", "") for v in b.get("environment", {}).get("environmentVariables", [])}
print("\t".join([
    b.get("projectName", ""),
    b.get("buildStatus", ""),
    b.get("resolvedSourceVersion", ""),
    env.get("MODE", ""),
    env.get("PROFILE", ""),
    env.get("STACKS", ""),
]))
')" || fail "could not read diff build $DIFF_BUILD_ID"

  local project status sha mode profile diff_stacks
  IFS=$'\t' read -r project status sha mode profile diff_stacks <<< "$fields"
  [[ "$project" == "${RUNNER_PROJECT_NAME:-edforge-deploy-runner}" ]] || fail "diff build belongs to another project"
  [[ "$status" == "SUCCEEDED" ]] || fail "diff build status is '$status', not SUCCEEDED"
  [[ "$mode" == "diff" ]] || fail "DIFF_BUILD_ID ran MODE='$mode', not diff"
  [[ "$profile" == "$PROFILE" ]] || fail "diff build profile '$profile' != '$PROFILE'"
  [[ "$sha" == "$resolved" ]] || fail "diff build commit ${sha:0:12} != this build's commit ${resolved:0:12}"
  [[ "$(stacks_csv "$diff_stacks")" == "$(stacks_csv "${STACKS:?}")" ]] || fail "diff build stacks '$diff_stacks' != '${STACKS}'"
  echo "    diff-first gate: OK (diff build succeeded for commit ${sha:0:12})"
}

# The CDK app synthesizes whole, and the SBT CognitoAuth construct bundles a
# Python Lambda for linux/arm64 in Docker. The runner is x86_64, so arm64
# containers need qemu registered with binfmt_misc (what docker/setup-qemu-action
# does in deploy-prod.yml). Pinned by digest.
BINFMT_IMAGE="tonistiigi/binfmt:qemu-v9.2.2-52@sha256:1b804311fe87047a4c96d38b4b3ef6f62fca8cd125265917a9e3dc3c996c39e6"

cmd_emulation() {
  echo "==> Registering arm64 emulation for Docker bundling"
  docker run --privileged --rm "$BINFMT_IMAGE" --install arm64 >/dev/null
  # Registration lands in the Docker host's kernel; the build container cannot
  # see binfmt_misc, so prove it by running an arm64 container instead.
  docker run --rm --platform linux/arm64 public.ecr.aws/docker/library/busybox:stable uname -m | grep -qx aarch64 \
    || fail "arm64 container did not run under emulation"
  echo "    arm64 emulation: OK"
}

cmd_preflight() {
  check_common_inputs
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  chmod 700 "$STATE_DIR"
  normalize_stacks "$STACKS" > "$STATE_DIR/stacks"
  : > "$RESULTS"
  echo "==> EdForge deploy runner preflight"
  echo "    profile: $PROFILE"
  echo "    mode:    $MODE"
  echo "    ref:     ${GIT_REF:-<unset>} -> ${CODEBUILD_RESOLVED_SOURCE_VERSION:0:12}"
  echo "    stacks:  $(paste -sd, - < "$STATE_DIR/stacks")"
  if [[ "$MODE" == "deploy" ]]; then
    check_diff_first_gate
  fi
}

load_cdk_params() {
  local env_file="$STATE_DIR/cdk.env"
  python3 "$REPO_ROOT/scripts/operations/load-prod-cdk-ssm.py" \
    --format shell \
    --prefix "/edforge/$PROFILE/cdk" \
    --out "$env_file" \
    --values-out "$REDACT_VALUES"
  # shellcheck disable=SC1090
  source "$env_file"
  rm -f "$env_file"
}

# run_step <label> <stack> <deploy.sh args...>; appends "<label> <stack> <exit>" to RESULTS.
run_step() {
  local label="$1" stack="$2" rc
  shift 2
  echo ""
  echo "==> ${label}: ${stack}"
  set +e
  (cd "$REPO_ROOT" && ./scripts/deploy.sh "$stack" "$PROFILE" "$@") 2>&1 \
    | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES"
  rc=${PIPESTATUS[0]}
  set -e
  echo "$label $stack $rc" >> "$RESULTS"
  return "$rc"
}

cmd_run() {
  check_common_inputs
  [[ -f "$STATE_DIR/stacks" ]] || fail "preflight did not run"
  local stacks=() stack i
  while IFS= read -r stack; do stacks+=("$stack"); done < "$STATE_DIR/stacks"

  load_cdk_params
  export EDFORGE_AWS_AUTH=oidc
  export EDFORGE_DEPLOY_LOG_DIR="$LOG_DIR"
  export CDK_NAG_ENABLED="${CDK_NAG_ENABLED:-false}"

  for i in "${!stacks[@]}"; do
    if [[ "$i" -eq 0 ]]; then
      run_step diff "${stacks[$i]}" --diff-only || fail "cdk diff failed for ${stacks[$i]}"
    else
      run_step diff "${stacks[$i]}" --diff-only --prebuilt-bundles || fail "cdk diff failed for ${stacks[$i]}"
    fi
  done

  if [[ "$MODE" != "deploy" ]]; then
    echo ""
    echo "==> MODE=diff: no deploy. Review the diff, then start MODE=deploy with DIFF_BUILD_ID=${CODEBUILD_BUILD_ID:-<this build>}"
    return 0
  fi

  for stack in "${stacks[@]}"; do
    run_step deploy "$stack" --prebuilt-bundles || fail "deploy failed for $stack; later stacks were not deployed"
  done
}

# Counts [+]/[-]/[~] resource lines in the newest raw diff log of a stack.
diff_counts() {
  local stack="$1" log
  log="$(find "$LOG_DIR" -maxdepth 1 -name "diff-${PROFILE}-${stack}-*.log" 2>/dev/null | sort | tail -n 1)"
  [[ -n "$log" ]] || { echo "n/a"; return; }
  local add mod del
  add="$(grep -cE '^\[\+\] AWS::' "$log" || true)"
  mod="$(grep -cE '^\[~\] AWS::' "$log" || true)"
  del="$(grep -cE '^\[-\] AWS::' "$log" || true)"
  echo "+${add} ~${mod} -${del}"
}

cmd_summary() {
  echo ""
  echo "==> EdForge deploy runner summary"
  echo "    profile: ${PROFILE:-<unset>}"
  echo "    mode:    ${MODE:-<unset>}"
  echo "    commit:  ${CODEBUILD_RESOLVED_SOURCE_VERSION:0:12}"
  echo "    build:   ${CODEBUILD_BUILD_NUMBER:-?}"
  if [[ -s "$RESULTS" ]]; then
    local label stack rc
    while read -r label stack rc; do
      if [[ "$label" == "diff" ]]; then
        echo "    diff     $stack exit=$rc resources=$(diff_counts "$stack")"
      else
        echo "    deploy   $stack exit=$rc"
      fi
    done < "$RESULTS"
  else
    echo "    (no steps ran)"
  fi
  local svc bundle
  for svc in identity academics finance; do
    bundle="$REPO_ROOT/server/application/dist-lambda/$svc/index.js"
    [[ -f "$bundle" ]] && echo "    bundle   $svc $(sha256sum "$bundle" | cut -c1-16)"
  done
  rm -f "$REDACT_VALUES"
  return 0
}

case "${1:-}" in
  preflight) cmd_preflight ;;
  emulation) cmd_emulation ;;
  run) cmd_run ;;
  summary) cmd_summary ;;
  normalize-stacks) normalize_stacks "${2:-}" ;;
  *) echo "Usage: $0 preflight|emulation|run|summary|normalize-stacks <STACKS>" >&2; exit 2 ;;
esac
