#!/usr/bin/env bash
#
# CodeBuild deploy runner entry point, called by buildspec-deploy.yml.
#
#   scripts/deploy/codebuild-run.sh preflight   # validate inputs + diff-first gate
#   scripts/deploy/codebuild-run.sh emulation   # register arm64 emulation for Docker bundling
#   scripts/deploy/codebuild-run.sh packages    # build the workspace packages the deploy imports
#   scripts/deploy/codebuild-run.sh run         # cdk diff every stack, then deploy if MODE=deploy
#   scripts/deploy/codebuild-run.sh summary     # sanitized summary for CloudWatch
#   scripts/deploy/codebuild-run.sh diff-summary # compact stack:+A~M-D:gate string for DIFF_SUMMARY
#   scripts/deploy/codebuild-run.sh receipt     # health/smoke/verdict string for DEPLOY_RECEIPT
#   scripts/deploy/codebuild-run.sh diff-class  # stack:noop|function-only|other;... for DIFF_CLASS
#   scripts/deploy/codebuild-run.sh retest-receipt # smoke/roles/verdict string for RETEST_RECEIPT
#   scripts/deploy/codebuild-run.sh retest-failures # failed check lines for RETEST_FAILURES
#   scripts/deploy/codebuild-run.sh inspect-result # sanitized counts for INSPECT_RESULT (MODE=inspect)
#   scripts/deploy/codebuild-run.sh normalize-stacks <STACKS>   # print the ordered stack list
#
# Inputs (build env): PROFILE, STACKS, MODE (diff|deploy|retest|publish|inspect), INSPECT_CHECK, GIT_REF, DIFF_BUILD_ID,
# ALLOW_IAM_CHANGES, ALLOW_DDB_CHANGES, plus RUNNER_PROFILE / RUNNER_PROJECT_NAME
# baked into the project by server/lib/deploy-runner/deploy-runner-stack.ts.
#
# Every deploy goes through ./scripts/deploy.sh. A deploy build always re-runs
# cdk diff first and only deploys the exact Lambda bundles it just diffed.
# Every diff passes scripts/deploy/diff-gates.py: no DynamoDB table destroy or
# replacement ever, other DynamoDB or IAM changes only when the matching ALLOW_*
# flag is true, and no change to an export another stack imports.
# A deploy build ends with a read-only smoke on the internal test tenant
# (scripts/smoke-tests/post-deploy-readonly.ts); a failed or unconfigured smoke
# fails the build. A MODE=retest build deploys and diffs nothing: it runs that
# smoke and the read-only role retest (post-deploy-roles.ts) on the commit
# that just went GREEN. A MODE=publish build deploys nothing: it publishes
# @aibrains/shared-types and @aibrains/pdf-renderer to npm when their versions
# are not on the registry yet. A MODE=inspect build deploys nothing and reads no
# item data: it prints queue depth, table and index item counts, or alarms in ALARM
# (scripts/deploy/inspect.sh), for agents that hold no AWS login.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="${EDFORGE_RUNNER_STATE_DIR:-/tmp/edforge-runner}"
LOG_DIR="$STATE_DIR/logs"
REDACT_VALUES="$STATE_DIR/redact-values"
RESULTS="$STATE_DIR/results"

# controlplane-stack is left out on purpose: its deploy rebuilds AdminWeb, and a
# bad bundle white-screens it. It needs the jsdom bundle check before it is added.
ALLOWED_STACKS=(
  shared-infra-stack
  tenant-template-stack-basic
  analytics-stack
  core-appplane-stack
)

# The CDK app hard-requires these (server/bin/ecs-saas-ref-template.ts).
REQUIRED_KEYS="CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS"
# Turns the deferred silo-tier SBT script jobs back on; never from the runner.
FORBIDDEN_KEYS="CDK_PARAM_SBT_SCRIPT_JOBS"
# SecureString leaves under /edforge/<PROFILE>/smoke/ (scripts/deploy/README.md).
SMOKE_LEAVES="USERNAME PASSWORD SCHOOL_ID TENANT_NAME"
# Read only by MODE=retest: the agent persona bundle (EDFORGE_TEST_PERSONAS).
RETEST_LEAVES="PERSONAS_KEY"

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

# "true" or "false"; anything that is not "true" counts as false.
flag_value() {
  [[ "$(echo "${1:-}" | tr '[:upper:]' '[:lower:]')" == "true" ]] && echo true || echo false
}

check_common_inputs() {
  [[ -n "${RUNNER_PROFILE:-}" ]] || fail "RUNNER_PROFILE is not set on the project"
  [[ -n "${PROFILE:-}" ]] || fail "PROFILE is required"
  [[ "$PROFILE" == "$RUNNER_PROFILE" ]] || fail "PROFILE '$PROFILE' does not match this runner's profile '$RUNNER_PROFILE'"
  case "${MODE:-}" in
    diff|deploy|retest|publish|inspect) ;;
    *) fail "MODE must be 'diff', 'deploy', 'retest', 'publish' or 'inspect' (got '${MODE:-}')" ;;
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
    env.get("ALLOW_IAM_CHANGES", "") or "-",
    env.get("ALLOW_DDB_CHANGES", "") or "-",
]))
')" || fail "could not read diff build $DIFF_BUILD_ID"

  local project status sha mode profile diff_stacks diff_iam diff_ddb
  IFS=$'\t' read -r project status sha mode profile diff_stacks diff_iam diff_ddb <<< "$fields"
  [[ "$project" == "${RUNNER_PROJECT_NAME:-edforge-deploy-runner}" ]] || fail "diff build belongs to another project"
  [[ "$status" == "SUCCEEDED" ]] || fail "diff build status is '$status', not SUCCEEDED"
  [[ "$mode" == "diff" ]] || fail "DIFF_BUILD_ID ran MODE='$mode', not diff"
  [[ "$profile" == "$PROFILE" ]] || fail "diff build profile '$profile' != '$PROFILE'"
  [[ "$sha" == "$resolved" ]] || fail "diff build commit ${sha:0:12} != this build's commit ${resolved:0:12}"
  [[ "$(stacks_csv "$diff_stacks")" == "$(stacks_csv "${STACKS:?}")" ]] || fail "diff build stacks '$diff_stacks' != '${STACKS}'"
  [[ "$(flag_value "$diff_iam")" == "$(flag_value "${ALLOW_IAM_CHANGES:-}")" ]] || fail "ALLOW_IAM_CHANGES differs from the diff build"
  [[ "$(flag_value "$diff_ddb")" == "$(flag_value "${ALLOW_DDB_CHANGES:-}")" ]] || fail "ALLOW_DDB_CHANGES differs from the diff build"
  echo "    diff-first gate: OK (diff build succeeded for commit ${sha:0:12})"
}

# The CDK app synthesizes whole, and the SBT CognitoAuth construct bundles a
# Python Lambda for linux/arm64 in Docker. The runner is x86_64, so arm64
# containers need qemu registered with binfmt_misc (what docker/setup-qemu-action
# does in deploy-prod.yml). Pinned by digest.
BINFMT_IMAGE="tonistiigi/binfmt:qemu-v9.2.2-52@sha256:1b804311fe87047a4c96d38b4b3ef6f62fca8cd125265917a9e3dc3c996c39e6"

cmd_emulation() {
  [[ "${MODE:-}" == "retest" || "${MODE:-}" == "publish" || "${MODE:-}" == "inspect" ]] && { echo "==> MODE=${MODE}: no Docker bundling"; return 0; }
  echo "==> Registering arm64 emulation for Docker bundling"
  docker run --privileged --rm "$BINFMT_IMAGE" --install arm64 >/dev/null
  # Registration lands in the Docker host's kernel; the build container cannot
  # see binfmt_misc, so prove it by running an arm64 container instead.
  docker run --rm --platform linux/arm64 public.ecr.aws/docker/library/busybox:stable uname -m | grep -qx aarch64 \
    || fail "arm64 container did not run under emulation"
  echo "    arm64 emulation: OK"
}

# Builds the workspace packages the deploy imports. `npm ci --ignore-scripts`
# skips their `prepare` builds, and a missing dist/ fails bundling (or worse,
# bundles stale types). Then refuses if any workspace package imported by the
# CDK app or the services still has no built entry point.
cmd_packages() {
  if [[ "${MODE:-}" == "inspect" ]]; then
    echo "==> MODE=inspect: nothing to build"
    return 0
  fi
  if [[ "${MODE:-}" == "publish" ]]; then
    echo "==> MODE=publish: shared-types is built by the publish step"
    return 0
  fi
  if [[ "${MODE:-}" == "retest" ]]; then
    # The smoke's contract checks import @aibrains/shared-types, whose
    # workspace entry point is dist/ (absent after npm ci --ignore-scripts).
    echo "==> MODE=retest: building shared-types for the smoke"
    (cd "$REPO_ROOT" && npm run build:shared-types >/dev/null)
    return 0
  fi
  echo "==> Building workspace packages"
  (cd "$REPO_ROOT" && npm run build:shared-types >/dev/null)
  (cd "$REPO_ROOT" && npm --workspace=packages/tenant-settings-resolver run build >/dev/null)
  (cd "$REPO_ROOT" && npm --workspace=packages/pdf-renderer run build >/dev/null)
  local name dir main missing=0
  while IFS= read -r name; do
    dir="$(grep -lE "\"name\": *\"${name}\"" "$REPO_ROOT"/packages/*/package.json 2>/dev/null | head -n 1)"
    [[ -n "$dir" ]] || continue
    dir="$(dirname "$dir")"
    main="$(node -p "require('$dir/package.json').main || 'index.js'")"
    if [[ -f "$dir/$main" ]]; then
      echo "    package: $name built"
    else
      echo "    GATE FAIL (packages): $name is imported but $main is missing"
      missing=1
    fi
  done < <(grep -rhoE "from '@(aibrains|edforge)/[a-z0-9-]+" \
    "$REPO_ROOT/server/bin" "$REPO_ROOT/server/lib" \
    "$REPO_ROOT/server/application/microservices" "$REPO_ROOT/server/application/libs" 2>/dev/null \
    | sed "s/^from '//" | sort -u)
  [[ "$missing" -eq 0 ]] || fail "imported workspace packages are not built"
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
  [[ -z "${CDK_PARAM_SBT_SCRIPT_JOBS:-}" ]] || fail "CDK_PARAM_SBT_SCRIPT_JOBS must not be set on a runner build"
  python3 "$REPO_ROOT/scripts/operations/load-prod-cdk-ssm.py" \
    --format shell \
    --prefix "/edforge/$PROFILE/cdk" \
    --out "$env_file" \
    --values-out "$REDACT_VALUES" \
    --manifest-name _MANIFEST \
    --require "$REQUIRED_KEYS" \
    --forbid "$FORBIDDEN_KEYS" \
    || fail "operator config in SSM failed the env gate"
  # shellcheck disable=SC1090
  source "$env_file"
  rm -f "$env_file"
}

latest_diff_log() {
  find "$LOG_DIR" -maxdepth 1 -name "diff-${PROFILE}-${1}-*.log" 2>/dev/null | sort | tail -n 1
}

# gate_diff <stack>: table/IAM and export gates on the stack's newest diff.
gate_diff() {
  local stack="$1" log template rc=0
  log="$(latest_diff_log "$stack")"
  template="$REPO_ROOT/server/cdk.out/${stack}.template.json"
  [[ -n "$log" ]] || fail "no diff log for $stack"
  [[ -f "$template" ]] || fail "no synthesized template for $stack"
  echo "==> gates: $stack"
  python3 "$REPO_ROOT/scripts/deploy/diff-gates.py" changes "$log" 2>&1 \
    | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES"
  [[ "${PIPESTATUS[0]}" -eq 0 ]] || rc=1
  python3 "$REPO_ROOT/scripts/deploy/diff-gates.py" exports "$stack" "$template" "$log" 2>&1 \
    | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES"
  [[ "${PIPESTATUS[0]}" -eq 0 ]] || rc=1
  echo "gate $stack $rc" >> "$RESULTS"
  return "$rc"
}

# health <label> <enforce:true|false>: read-only prod health check
# (scripts/operations/aws-monitor-check.sh). Enforcing fails on a non-zero
# exit, a Disabled event source mapping or an alarm in ALARM.
health() {
  local label="$1" enforce="$2" out rc=0
  echo ""
  echo "==> health: $label"
  out="$(bash "$REPO_ROOT/scripts/operations/aws-monitor-check.sh" 2>&1)" || rc=$?
  printf '%s\n' "$out" | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES"
  if [[ "$rc" -ne 0 ]] || grep -qE 'state=(Disabled|ALARM)' <<< "$out"; then
    echo "health $label 1" >> "$RESULTS"
    [[ "$enforce" == "true" ]] && return 1
    echo "    (informational in MODE=diff)"
    return 0
  fi
  echo "health $label 0" >> "$RESULTS"
}

# Writes the smoke's inputs to a mode-600 env file: the SMOKE_LEAVES from SSM
# and the API URL, user pool and app client from the stacks' outputs. Every
# value, and the API host, is appended to REDACT_VALUES first. Prints key
# names only.
load_smoke_inputs() {
  # shellcheck disable=SC2086
  python3 - "$PROFILE" "$1" "$REDACT_VALUES" $SMOKE_LEAVES ${2:-} <<'PY'
import json, os, shlex, subprocess, sys
from urllib.parse import urlparse

profile, env_file, redact_file, *leaves = sys.argv[1:]

def aws(*args):
    res = subprocess.run(["aws", *args, "--output", "json"], capture_output=True, text=True)
    return json.loads(res.stdout) if res.returncode == 0 and res.stdout.strip() else None

prefix = f"/edforge/{profile}/smoke"
got = aws("ssm", "get-parameters", "--names", *[f"{prefix}/{l}" for l in leaves], "--with-decryption") or {}
params = {p["Name"].rsplit("/", 1)[-1]: p.get("Value", "") for p in got.get("Parameters", [])}

def outputs(stack):
    d = aws("cloudformation", "describe-stacks", "--stack-name", stack) or {}
    return {o["OutputKey"]: o.get("OutputValue", "") for o in ((d.get("Stacks") or [{}])[0].get("Outputs") or [])}

shared, tenant = outputs("shared-infra-stack"), outputs("tenant-template-stack-basic")
values = {
    "EDFORGE_API_BASE": shared.get("TenantApiLambdaUrl", ""),
    "SMOKE_USER_POOL_ID": tenant.get("TenantUserpoolId", ""),
    "SMOKE_CLIENT_ID": tenant.get("UserPoolClientId", ""),
    **{f"SMOKE_{l}": params.get(l, "") for l in leaves},
}
missing = [k for k, v in values.items() if not v]
if missing:
    print(f"    smoke config missing: {', '.join(missing)}", file=sys.stderr)
    sys.exit(2)

secrets = {v for v in values.values() if len(v) >= 4}
host = urlparse(values["EDFORGE_API_BASE"]).hostname
if host:
    secrets.add(host)
with open(redact_file, "a", encoding="utf-8") as fh:
    fh.write("".join(f"{v}\n" for v in sorted(secrets, key=len, reverse=True)))
fd = os.open(env_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    fh.write("".join(f"export {k}={shlex.quote(v)}\n" for k, v in values.items()))
print(f"    smoke inputs: {', '.join(values)}")
PY
}

# MODE=retest: keeps the FAIL lines of a smoke/roles run (role, route, status,
# nothing else) so the completion comment can name them. Only lines made of
# route-shaped characters survive; the timing is dropped.
keep_failures() {
  [[ "${MODE:-}" == "retest" ]] || return 0
  grep -E '^ *FAIL ' "$1" 2>/dev/null \
    | sed -E 's/^ *FAIL +//; s/ +[0-9]+ms$//; s/ +/ /g' \
    | grep -E "^[A-Za-z0-9 /_{}.<=>()'-]{1,110}$" | grep -vE '<[a-z-]+>' >> "$STATE_DIR/retest-failures" || true
}

# Read-only role retest (MODE=retest). Appends
# "roles post-deploy <rc> <passed>/<total>|missing" to RESULTS.
roles() {
  local env_file="$STATE_DIR/roles.env" out="$STATE_DIR/roles.out" rc result
  echo ""
  echo "==> retest: roles (read-only, internal test tenant)"
  if ! load_smoke_inputs "$env_file" "$RETEST_LEAVES"; then
    rm -f "$env_file"
    echo "roles post-deploy 1 missing" >> "$RESULTS"
    return 1
  fi
  set +e
  (
    trap 'rm -f "$env_file"' EXIT
    # shellcheck disable=SC1090
    source "$env_file"
    rm -f "$env_file"
    cd "$REPO_ROOT" && npx --no-install ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/post-deploy-roles.ts
  ) 2>&1 | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES" | tee "$out"
  rc=${PIPESTATUS[0]}
  set -e
  rm -f "$env_file"
  result="$(sed -nE 's/^ROLES_RESULT passed=([0-9]+) total=([0-9]+)$/\1\/\2/p' "$out" | tail -n 1)"
  keep_failures "$out"
  rm -f "$out"
  [[ -n "$result" ]] || result="0/0"
  if [[ "$rc" -eq 0 ]] && { [[ "${result%/*}" != "${result#*/}" ]] || [[ "$result" == "0/0" ]]; }; then
    rc=1
  fi
  echo "roles post-deploy $rc $result" >> "$RESULTS"
  return "$rc"
}

# MODE=retest: nothing is diffed or deployed. Smoke and roles both run so the
# receipt carries both counts; either failing fails the build.
cmd_retest() {
  local rc=0
  smoke || rc=1
  roles || rc=1
  [[ "$rc" -eq 0 ]] || fail "post-deploy retest failed"
}

# Read-only post-deploy smoke (#1586). Appends
# "smoke post-deploy <rc> <passed>/<total>|missing" to RESULTS.
smoke() {
  local env_file="$STATE_DIR/smoke.env" out="$STATE_DIR/smoke.out" rc result
  echo ""
  echo "==> smoke: post-deploy (read-only, internal test tenant)"
  if ! load_smoke_inputs "$env_file"; then
    rm -f "$env_file"
    echo "smoke post-deploy 1 missing" >> "$RESULTS"
    return 1
  fi
  set +e
  (
    trap 'rm -f "$env_file"' EXIT
    # shellcheck disable=SC1090
    source "$env_file"
    rm -f "$env_file"
    cd "$REPO_ROOT" && npx --no-install ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/post-deploy-readonly.ts
  ) 2>&1 | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES" | tee "$out"
  rc=${PIPESTATUS[0]}
  set -e
  rm -f "$env_file"
  result="$(sed -nE 's/^SMOKE_RESULT passed=([0-9]+) total=([0-9]+)$/\1\/\2/p' "$out" | tail -n 1)"
  keep_failures "$out"
  rm -f "$out"
  [[ -n "$result" ]] || result="0/0"
  if [[ "$rc" -eq 0 ]] && { [[ "${result%/*}" != "${result#*/}" ]] || [[ "$result" == "0/0" ]]; }; then
    rc=1
  fi
  echo "smoke post-deploy $rc $result" >> "$RESULTS"
  return "$rc"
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

# MODE=inspect: read-only counts for agents (scripts/deploy/inspect.sh). The check name
# is an allowlist; the output keeps only lines of safe characters.
cmd_inspect() {
  case "${INSPECT_CHECK:-}" in
    dlq|tables|alarms|errors|dlq-history|cost|logs) ;;
    *) fail "INSPECT_CHECK must be dlq, tables, alarms, errors, dlq-history, cost or logs (got '${INSPECT_CHECK:-}')" ;;
  esac
  echo ""
  echo "==> inspect: ${INSPECT_CHECK} (read-only, metadata and counts only)"
  bash "$REPO_ROOT/scripts/deploy/inspect.sh" "$INSPECT_CHECK" > "$STATE_DIR/inspect-result" || fail "inspect ${INSPECT_CHECK} failed"
  cat "$STATE_DIR/inspect-result"
}

# Emits the inspect result for CodeBuild's exported INSPECT_RESULT variable:
# up to 40 lines joined by "|", each of route-safe characters only.
cmd_inspect_result() {
  [[ "${MODE:-}" == "inspect" && -s "$STATE_DIR/inspect-result" ]] || return 0
  grep -E '^[A-Za-z0-9 /_.=:,()-]{1,110}$' "$STATE_DIR/inspect-result" | head -n 40 | paste -sd '|' - | cut -c1-3500
}

cmd_run() {
  check_common_inputs
  [[ -f "$STATE_DIR/stacks" ]] || fail "preflight did not run"
  local stacks=() stack i
  while IFS= read -r stack; do stacks+=("$stack"); done < "$STATE_DIR/stacks"

  if [[ "$MODE" == "retest" ]]; then
    cmd_retest
    return 0
  fi
  if [[ "$MODE" == "publish" ]]; then
    cmd_publish
    return 0
  fi
  if [[ "$MODE" == "inspect" ]]; then
    cmd_inspect
    return 0
  fi

  load_cdk_params
  export EDFORGE_AWS_AUTH=oidc
  export EDFORGE_DEPLOY_LOG_DIR="$LOG_DIR"
  export CDK_NAG_ENABLED="${CDK_NAG_ENABLED:-false}"

  export ALLOW_IAM_CHANGES ALLOW_DDB_CHANGES
  ALLOW_IAM_CHANGES="$(flag_value "${ALLOW_IAM_CHANGES:-}")"
  ALLOW_DDB_CHANGES="$(flag_value "${ALLOW_DDB_CHANGES:-}")"
  echo "    allow:   iam=$ALLOW_IAM_CHANGES ddb=$ALLOW_DDB_CHANGES"

  local gates_failed=0
  for i in "${!stacks[@]}"; do
    # --exclusively: cdk diff would otherwise also diff the stacks this one
    # depends on, so each log (and its gates) would repeat the upstream changes.
    if [[ "$i" -eq 0 ]]; then
      run_step diff "${stacks[$i]}" --diff-only --exclusively || fail "cdk diff failed for ${stacks[$i]}"
    else
      run_step diff "${stacks[$i]}" --diff-only --prebuilt-bundles --exclusively || fail "cdk diff failed for ${stacks[$i]}"
    fi
    gate_diff "${stacks[$i]}" || gates_failed=1
  done
  [[ "$gates_failed" -eq 0 ]] || fail "a diff gate failed; nothing was deployed"

  if [[ "$MODE" != "deploy" ]]; then
    health current-prod false
    echo ""
    echo "==> MODE=diff: no deploy. Review the diff, then start MODE=deploy with DIFF_BUILD_ID=${CODEBUILD_BUILD_ID:-<this build>}"
    return 0
  fi

  health before-deploy true || fail "prod is unhealthy before the deploy; nothing was deployed"
  for stack in "${stacks[@]}"; do
    run_step deploy "$stack" --prebuilt-bundles --exclusively || fail "deploy failed for $stack; later stacks were not deployed"
    health "after-$stack" true || fail "prod is unhealthy after $stack; later stacks were not deployed"
  done
  smoke || fail "post-deploy smoke failed"
}

# MODE=publish: stages @aibrains/shared-types, then @aibrains/pdf-renderer
# (which depends on it), on npm when their version is not on the registry yet
# (a merged PR that changed a package.json starts this build; a re-run is a
# no-op). `npm stage publish` needs no 2FA and works with any token; the owner
# approves each staged version with 2FA (npm stage approve), because npm is
# ending direct publishing with 2FA-bypass tokens. Reads the npm token from
# SSM, never prints it. Appends
# "publish <short-name> <rc> <version>:staged|present|failed" to RESULTS.
cmd_publish() {
  publish_package shared-types @aibrains/shared-types
  publish_package pdf-renderer @aibrains/pdf-renderer
}

# One short, secret-free reason for the completion comment (PUBLISH_FAILURE).
publish_reason() {
  printf '%s %s\n' "$short" "$*" | tr -cd 'A-Za-z0-9 :_.@/\n-' | cut -c1-120 > "$STATE_DIR/publish-failure"
}

# npm CLI that has `npm stage` (the build image ships an older npm).
STAGE_NPM_VERSION="11.21.3"

# publish_package <directory under packages/> <expected npm name>
publish_package() {
  short="$1"
  local expected="$2"
  local dir="$REPO_ROOT/packages/$short" name version param token npmrc rc=0
  name="$(node -p "require('$dir/package.json').name")"
  version="$(node -p "require('$dir/package.json').version")"
  [[ "$name" == "$expected" ]] || fail "unexpected package name in packages/$short"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$name version '$version' is not a plain x.y.z"
  echo "==> publish: $name@$version"
  if npm view "$name@$version" version >/dev/null 2>&1; then
    echo "    $version is already on the registry; nothing to publish"
    echo "publish $short 0 $version:present" >> "$RESULTS"
    return 0
  fi
  (cd "$REPO_ROOT" && npm run build:shared-types >/dev/null) || { publish_reason "shared-types build"; fail "shared-types build failed"; }
  (cd "$REPO_ROOT" && npm --workspace="packages/$short" run build >/dev/null) || { publish_reason "$short build"; fail "$name build failed"; }
  (cd "$dir" && npm test --silent -- --ci) || { publish_reason "$short tests"; fail "$name tests failed; nothing was published"; }
  param="/edforge/$PROFILE/npm/publish-token"
  local ssm_err
  ssm_err="$(mktemp)"
  token="$(aws ssm get-parameter --name "$param" --with-decryption --query Parameter.Value --output text 2>"$ssm_err")" \
    || { publish_reason "ssm $(grep -oE '\(([A-Za-z]+)\)' "$ssm_err" | head -n 1 | tr -d '()')"; rm -f "$ssm_err"; fail "npm publish token is not readable at $param"; }
  rm -f "$ssm_err"
  [[ -n "$token" && "$token" != "None" ]] || { publish_reason "token empty"; fail "npm publish token is empty"; }
  printf '%s\n' "$token" >> "$REDACT_VALUES"
  npmrc="$(mktemp)"
  chmod 600 "$npmrc"
  printf '//registry.npmjs.org/:_authToken=%s\n' "$token" > "$npmrc"
  set +e
  local pubout
  pubout="$(mktemp)"
  (cd "$dir" && npm exec --yes --package="npm@$STAGE_NPM_VERSION" -- npm stage publish --access public --userconfig "$npmrc") 2>&1 | tee "$pubout" \
    | perl "$REPO_ROOT/scripts/deploy/redact-stream.pl" "$REDACT_VALUES"
  rc=${PIPESTATUS[0]}
  set -e
  rm -f "$npmrc"
  if [[ "$rc" -ne 0 ]]; then
    publish_reason "npm stage $(grep -oE 'npm (error|ERR!) code [A-Z0-9_]+' "$pubout" | head -n 1 | awk '{print $NF}')"
  fi
  rm -f "$pubout"
  unset token
  if [[ "$rc" -ne 0 ]]; then
    echo "publish $short 1 $version:failed" >> "$RESULTS"
    fail "staging $name@$version failed"
  fi
  echo "    $name@$version is staged; the owner approves it with 2FA (npm stage approve)"
  echo "publish $short 0 $version:staged" >> "$RESULTS"
}

# Counts [+]/[-]/[~] resource lines in the newest raw diff log of a stack.
diff_counts() {
  local stack="$1" log
  log="$(latest_diff_log "$stack")"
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
    local label stack rc extra
    while read -r label stack rc extra; do
      case "$label" in
        diff) echo "    diff     $stack exit=$rc resources=$(diff_counts "$stack")" ;;
        gate) echo "    gates    $stack $([[ "$rc" -eq 0 ]] && echo pass || echo FAIL)" ;;
        health) echo "    health   $stack $([[ "$rc" -eq 0 ]] && echo ok || echo UNHEALTHY)" ;;
        roles) echo "    roles    $stack $([[ "$rc" -eq 0 ]] && echo pass || echo FAIL) $extra" ;;
        smoke) echo "    smoke    $stack $([[ "$rc" -eq 0 ]] && echo pass || echo FAIL) $extra" ;;
        publish) echo "    publish  $stack $([[ "$rc" -eq 0 ]] && echo ok || echo FAIL) $extra" ;;
        *) echo "    deploy   $stack exit=$rc" ;;
      esac
    done < "$RESULTS"
  else
    echo "    (no steps ran)"
  fi
  local svc bundle
  for svc in identity academics finance; do
    bundle="$REPO_ROOT/server/application/dist-lambda/$svc/index.js"
    [[ -f "$bundle" ]] && echo "    bundle   $svc $(sha256sum "$bundle" | cut -c1-16)"
  done
  write_checksums
  rm -f "$REDACT_VALUES"
  return 0
}

# SHA256SUMS lists every file uploaded as the build's artifact (the three
# service bundles and the sharp layer), so two builds can be compared byte for
# byte. Always written, so the artifact upload has a file even when the build
# stopped before bundling.
write_checksums() {
  local out="$REPO_ROOT/SHA256SUMS" dir
  : > "$out"
  for dir in identity academics finance layers/sharp; do
    [[ -d "$REPO_ROOT/server/application/dist-lambda/$dir" ]] || continue
    (cd "$REPO_ROOT" && find "server/application/dist-lambda/$dir" -type f -print0 | sort -z | xargs -0 -r sha256sum) >> "$out"
  done
  echo "    artifact $(wc -l < "$out" | tr -d ' ') file(s) listed in SHA256SUMS"
}

# Emits a compact, strictly structured stack diff summary for CodeBuild's
# exported DIFF_SUMMARY variable: "stack:+A~M-D:pass;...". Contains only stack
# names, resource counts and gate status (no ARNs, account IDs or raw logs).
cmd_diff_summary() {
  [[ -s "$RESULTS" ]] || return 0
  local label stack rc extra counts gate_rc gate entries=()
  while read -r label stack rc extra; do
    [[ "$label" == "diff" ]] || continue
    counts="$(diff_counts "$stack" | tr -d ' ')"
    gate_rc="$(awk -v s="$stack" '$1=="gate" && $2==s { v=$3 } END { print v }' "$RESULTS")"
    if [[ -z "$gate_rc" ]]; then
      gate="pending"
    elif [[ "$gate_rc" == "0" ]]; then
      gate="pass"
    else
      gate="fail"
    fi
    entries+=("${stack}:${counts}:${gate}")
  done < "$RESULTS"
  if [[ ${#entries[@]} -gt 0 ]]; then
    local IFS=';'
    printf '%s\n' "${entries[*]}"
  fi
}

# Emits the deploy receipt for CodeBuild's exported DEPLOY_RECEIPT variable:
# "health=ok|unhealthy|n/a;smoke=<passed>/<total>|missing|n/a;verdict=GREEN|RED".
# GREEN only when every step passed and the smoke ran; MODE=diff emits nothing.
cmd_receipt() {
  [[ "${MODE:-}" == "deploy" ]] || return 0
  local health="n/a" smoke="n/a" verdict="GREEN" label stack rc extra
  if [[ -s "$RESULTS" ]]; then
    while read -r label stack rc extra; do
      [[ "$rc" == "0" ]] || verdict="RED"
      case "$label" in
        health) if [[ "$rc" != "0" ]]; then health="unhealthy"; elif [[ "$health" == "n/a" ]]; then health="ok"; fi ;;
        smoke) smoke="$extra" ;;
      esac
    done < "$RESULTS"
  fi
  [[ "$smoke" =~ ^([0-9]+/[0-9]+|missing)$ ]] || smoke="n/a"
  [[ "$smoke" =~ ^[0-9]+/[0-9]+$ ]] || verdict="RED"
  printf 'health=%s;smoke=%s;verdict=%s\n' "$health" "$smoke" "$verdict"
}

# Emits each diffed stack's class for CodeBuild's exported DIFF_CLASS variable:
# "stack:noop|function-only|other;...". The webhook bridge auto-deploys only when
# every stack is noop or function-only (diff-gates.py classify).
cmd_diff_class() {
  [[ -s "$RESULTS" ]] || return 0
  local label stack rc extra log cls entries=()
  while read -r label stack rc extra; do
    [[ "$label" == "diff" ]] || continue
    log="$(latest_diff_log "$stack")"
    if [[ -n "$log" && "$rc" == "0" ]]; then
      cls="$(python3 "$REPO_ROOT/scripts/deploy/diff-gates.py" classify "$log" 2>/dev/null || echo other)"
    else
      cls="other"
    fi
    [[ "$cls" =~ ^(noop|function-only|other)$ ]] || cls="other"
    entries+=("${stack}:${cls}")
  done < "$RESULTS"
  if [[ ${#entries[@]} -gt 0 ]]; then
    local IFS=';'
    printf '%s\n' "${entries[*]}"
  fi
}

# Emits the retest receipt for CodeBuild's exported RETEST_RECEIPT variable:
# "smoke=<passed>/<total>|missing|n/a;roles=<passed>/<total>|missing|n/a;verdict=GREEN|RED".
cmd_retest_receipt() {
  [[ "${MODE:-}" == "retest" ]] || return 0
  local smoke="n/a" roles="n/a" verdict="GREEN" label stack rc extra
  if [[ -s "$RESULTS" ]]; then
    while read -r label stack rc extra; do
      [[ "$rc" == "0" ]] || verdict="RED"
      case "$label" in
        smoke) smoke="$extra" ;;
        roles) roles="$extra" ;;
      esac
    done < "$RESULTS"
  fi
  [[ "$smoke" =~ ^([0-9]+/[0-9]+|missing)$ ]] || smoke="n/a"
  [[ "$roles" =~ ^([0-9]+/[0-9]+|missing)$ ]] || roles="n/a"
  [[ "$smoke" =~ ^[0-9]+/[0-9]+$ && "$roles" =~ ^[0-9]+/[0-9]+$ ]] || verdict="RED"
  printf 'smoke=%s;roles=%s;verdict=%s\n' "$smoke" "$roles" "$verdict"
}

# Emits the failed checks for CodeBuild's exported RETEST_FAILURES variable:
# up to 30 "role GET /route status (want allow|deny)" entries joined by "|".
cmd_retest_failures() {
  [[ "${MODE:-}" == "retest" && -s "$STATE_DIR/retest-failures" ]] || return 0
  head -n 30 "$STATE_DIR/retest-failures" | paste -sd '|' - | cut -c1-3500
}

case "${1:-}" in
  preflight) cmd_preflight ;;
  emulation) cmd_emulation ;;
  packages) cmd_packages ;;
  run) cmd_run ;;
  summary) cmd_summary ;;
  diff-summary) cmd_diff_summary ;;
  receipt) cmd_receipt ;;
  diff-class) cmd_diff_class ;;
  retest-receipt) cmd_retest_receipt ;;
  retest-failures) cmd_retest_failures ;;
  publish-failure) [[ "${MODE:-}" == "publish" && -s "$STATE_DIR/publish-failure" ]] && cat "$STATE_DIR/publish-failure" || true ;;
  inspect-result) cmd_inspect_result ;;
  normalize-stacks) normalize_stacks "${2:-}" ;;
  *) echo "Usage: $0 preflight|emulation|packages|run|summary|diff-summary|receipt|diff-class|retest-receipt|retest-failures|inspect-result|normalize-stacks <STACKS>" >&2; exit 2 ;;
esac
