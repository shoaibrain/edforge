#!/usr/bin/env bash
#
# Run an EdForge CDK diff or deploy on the in-account CodeBuild runner
# (edforge-deploy-runner) and stream its logs. Nothing builds locally.
#
#   scripts/deploy-cloud.sh --profile prod --mode diff --stacks all-basic-ordered --ref main
#   scripts/deploy-cloud.sh --profile prod --mode deploy --diff-build <build-id-printed-by-the-diff>
#
# Options:
#   --profile <name>       Target environment profile (must match the runner's). Required.
#   --mode diff|deploy     Default diff. deploy requires --diff-build.
#   --stacks <list>        Comma list or preset (all-basic-ordered, identity, ...). Default all-basic-ordered.
#   --ref <branch|sha>     Source to diff. Default main. Ignored for deploy (it uses the diffed commit).
#   --diff-build <id>      Succeeded MODE=diff build to deploy from.
#   --allow-iam-changes    Let the diff gate pass IAM changes you reviewed (diff only;
#                          a deploy takes the flag from its diff build).
#   --allow-ddb-changes    Same for DynamoDB changes other than a destroy or replacement,
#                          which always fail.
#   --aws-profile <name>   Local AWS CLI profile for start-build/log tail. Default: --profile.
#   --project <name>       CodeBuild project. Default edforge-deploy-runner.
#   --no-follow            Start the build and print its id without tailing.
#   --yes                  Skip the typed confirmation for a prod deploy.

set -euo pipefail

PROFILE=""
MODE="diff"
STACKS="all-basic-ordered"
REF="main"
DIFF_BUILD=""
AWS_PROFILE_ARG=""
PROJECT="edforge-deploy-runner"
FOLLOW="true"
ASSUME_YES="false"
ALLOW_IAM="false"
ALLOW_DDB="false"

usage() { sed -n '3,23p' "$0" | sed 's/^# \{0,1\}//'; }
fail() { echo "FATAL: $*" >&2; exit 2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-}"; shift 2 ;;
    --stacks) STACKS="${2:-}"; shift 2 ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --diff-build) DIFF_BUILD="${2:-}"; shift 2 ;;
    --aws-profile) AWS_PROFILE_ARG="${2:-}"; shift 2 ;;
    --project) PROJECT="${2:-}"; shift 2 ;;
    --no-follow) FOLLOW="false"; shift ;;
    --yes) ASSUME_YES="true"; shift ;;
    --allow-iam-changes) ALLOW_IAM="true"; shift ;;
    --allow-ddb-changes) ALLOW_DDB="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument: $1 (see --help)" ;;
  esac
done

[[ -n "$PROFILE" ]] || fail "--profile is required"
[[ "$PROFILE" =~ ^[a-z][a-z0-9-]{1,31}$ ]] || fail "--profile is malformed"
[[ "$STACKS" =~ ^[a-z0-9,-]+$ ]] || fail "--stacks may only contain a-z, 0-9, '-' and ','"
[[ "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "--ref is malformed"
command -v aws >/dev/null 2>&1 || fail "aws CLI not found"
command -v python3 >/dev/null 2>&1 || fail "python3 not found"

AWS_ARGS=(--profile "${AWS_PROFILE_ARG:-$PROFILE}")

build_field() {
  # build_field <build-id> <python expression over `b`>; b is {} when the build is unknown.
  { aws "${AWS_ARGS[@]}" codebuild batch-get-builds --ids "$1" --output json 2>/dev/null || true; } \
    | python3 -c "import json,sys; raw=sys.stdin.read().strip(); bs=(json.loads(raw) if raw else {}).get('builds',[]); b=bs[0] if bs else {}; print($2)"
}

SOURCE_VERSION="$REF"
case "$MODE" in
  diff)
    [[ -z "$DIFF_BUILD" ]] || fail "--diff-build only applies to --mode deploy"
    ;;
  deploy)
    [[ -n "$DIFF_BUILD" ]] || fail "--mode deploy requires --diff-build <id of a succeeded diff build>"
    [[ "$ALLOW_IAM" == "false" && "$ALLOW_DDB" == "false" ]] \
      || fail "--allow-* flags apply to the diff build; a deploy takes them from --diff-build"
    STATUS="$(build_field "$DIFF_BUILD" "b.get('buildStatus','')")"
    [[ "$STATUS" == "SUCCEEDED" ]] || fail "diff build status is '${STATUS:-not found}', not SUCCEEDED"
    SOURCE_VERSION="$(build_field "$DIFF_BUILD" "b.get('resolvedSourceVersion','')")"
    [[ "$SOURCE_VERSION" =~ ^[0-9a-f]{40}$ ]] || fail "diff build has no resolved commit"
    diff_env() {
      build_field "$DIFF_BUILD" "{v['name']: v.get('value','') for v in b.get('environment',{}).get('environmentVariables',[])}.get('$1','')"
    }
    STACKS="$(diff_env STACKS)"
    [[ "$(diff_env ALLOW_IAM_CHANGES)" == "true" ]] && ALLOW_IAM="true"
    [[ "$(diff_env ALLOW_DDB_CHANGES)" == "true" ]] && ALLOW_DDB="true"
    echo "==> Deploying commit ${SOURCE_VERSION:0:12} (from diff build), stacks: $STACKS, allow iam=$ALLOW_IAM ddb=$ALLOW_DDB"
    if [[ "$PROFILE" == "prod" && "$ASSUME_YES" != "true" ]]; then
      read -r -p "Type 'prod' to deploy to production: " CONFIRM
      [[ "$CONFIRM" == "prod" ]] || fail "not confirmed"
    fi
    ;;
  *) fail "--mode must be diff or deploy" ;;
esac

ENV_OVERRIDES="$(python3 - "$PROFILE" "$STACKS" "$MODE" "$REF" "$DIFF_BUILD" "$ALLOW_IAM" "$ALLOW_DDB" <<'PY'
import json, sys
names = ["PROFILE", "STACKS", "MODE", "GIT_REF", "DIFF_BUILD_ID", "ALLOW_IAM_CHANGES", "ALLOW_DDB_CHANGES"]
print(json.dumps([{"name": n, "value": v, "type": "PLAINTEXT"} for n, v in zip(names, sys.argv[1:])]))
PY
)"

BUILD_ID="$(aws "${AWS_ARGS[@]}" codebuild start-build \
  --project-name "$PROJECT" \
  --source-version "$SOURCE_VERSION" \
  --environment-variables-override "$ENV_OVERRIDES" \
  --query 'build.id' --output text)"
[[ -n "$BUILD_ID" && "$BUILD_ID" != "None" ]] || fail "start-build returned no build id"
echo "==> Started $MODE build: $BUILD_ID"

if [[ "$FOLLOW" != "true" ]]; then
  exit 0
fi

LOG_GROUP="/aws/codebuild/$PROJECT"
LOG_STREAM="${BUILD_ID#*:}"
echo "==> Streaming $LOG_GROUP (Ctrl-C stops streaming; the build keeps running)"

# Poll the build's log stream and print new lines. CloudWatch delivers the
# last lines after the build status flips, so after the build ends keep
# polling until two passes in a row bring nothing new.
TOKEN_FILE="$(mktemp)"
COUNT_FILE="$(mktemp)"
trap 'rm -f "$TOKEN_FILE" "$COUNT_FILE"' EXIT

# Prints one page of new events and writes how many to COUNT_FILE.
print_new_events() {
  local token json
  local args=(logs get-log-events --log-group-name "$LOG_GROUP" --log-stream-name "$LOG_STREAM" --start-from-head --output json)
  token="$(cat "$TOKEN_FILE")"
  [[ -n "$token" ]] && args+=(--next-token "$token")
  echo 0 > "$COUNT_FILE"
  json="$(aws "${AWS_ARGS[@]}" "${args[@]}" 2>/dev/null)" || return 0
  printf '%s' "$json" | python3 -c '
import json, sys
d = json.load(sys.stdin)
events = d.get("events", [])
for e in events:
    m = e["message"]
    sys.stdout.write(m if m.endswith("\n") else m + "\n")
open(sys.argv[1], "w").write(d.get("nextForwardToken", ""))
open(sys.argv[2], "w").write(str(len(events)))
' "$TOKEN_FILE" "$COUNT_FILE"
}

# Prints every page available now; sets DRAINED to the number of events.
drain() {
  local n
  DRAINED=0
  while :; do
    print_new_events
    n="$(cat "$COUNT_FILE")"
    [[ "$n" -gt 0 ]] || break
    DRAINED=$((DRAINED + n))
  done
}

STATUS="IN_PROGRESS"
while [[ "$STATUS" == "IN_PROGRESS" ]]; do
  drain
  sleep 10
  STATUS="$(build_field "$BUILD_ID" "b.get('buildStatus','IN_PROGRESS')")"
done
QUIET=0
for _ in $(seq 1 12); do
  sleep 5
  drain
  if [[ "$DRAINED" -gt 0 ]]; then
    QUIET=0
  else
    QUIET=$((QUIET + 1))
    [[ "$QUIET" -ge 2 ]] && break
  fi
done

echo ""
echo "==> Build $BUILD_ID finished: $STATUS"
if [[ "$STATUS" == "SUCCEEDED" && "$MODE" == "diff" ]]; then
  echo "    Review the diff above, then deploy exactly this commit with:"
  echo "    scripts/deploy-cloud.sh --profile $PROFILE --mode deploy --diff-build $BUILD_ID"
fi
[[ "$STATUS" == "SUCCEEDED" ]]
