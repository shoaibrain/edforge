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

usage() { sed -n '3,19p' "$0" | sed 's/^# \{0,1\}//'; }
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
  # build_field <build-id> <python expression over `b`>
  aws "${AWS_ARGS[@]}" codebuild batch-get-builds --ids "$1" --output json \
    | python3 -c "import json,sys; bs=json.load(sys.stdin).get('builds',[]); b=bs[0] if bs else {}; print($2)"
}

SOURCE_VERSION="$REF"
case "$MODE" in
  diff)
    [[ -z "$DIFF_BUILD" ]] || fail "--diff-build only applies to --mode deploy"
    ;;
  deploy)
    [[ -n "$DIFF_BUILD" ]] || fail "--mode deploy requires --diff-build <id of a succeeded diff build>"
    STATUS="$(build_field "$DIFF_BUILD" "b.get('buildStatus','')")"
    [[ "$STATUS" == "SUCCEEDED" ]] || fail "diff build status is '${STATUS:-not found}', not SUCCEEDED"
    SOURCE_VERSION="$(build_field "$DIFF_BUILD" "b.get('resolvedSourceVersion','')")"
    [[ "$SOURCE_VERSION" =~ ^[0-9a-f]{40}$ ]] || fail "diff build has no resolved commit"
    STACKS="$(build_field "$DIFF_BUILD" "{v['name']: v.get('value','') for v in b.get('environment',{}).get('environmentVariables',[])}.get('STACKS','')")"
    echo "==> Deploying commit ${SOURCE_VERSION:0:12} (from diff build), stacks: $STACKS"
    if [[ "$PROFILE" == "prod" && "$ASSUME_YES" != "true" ]]; then
      read -r -p "Type 'prod' to deploy to production: " CONFIRM
      [[ "$CONFIRM" == "prod" ]] || fail "not confirmed"
    fi
    ;;
  *) fail "--mode must be diff or deploy" ;;
esac

ENV_OVERRIDES="$(python3 - "$PROFILE" "$STACKS" "$MODE" "$REF" "$DIFF_BUILD" <<'PY'
import json, sys
names = ["PROFILE", "STACKS", "MODE", "GIT_REF", "DIFF_BUILD_ID"]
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

# Wait for the stream to exist, then tail it until the build leaves IN_PROGRESS
# and the last phase line has arrived (CloudWatch delivery lags the status).
TAIL_PID=""
TAIL_OUT="$(mktemp)"
cleanup() { [[ -n "$TAIL_PID" ]] && kill "$TAIL_PID" 2>/dev/null || true; rm -f "$TAIL_OUT"; }
trap cleanup EXIT

STATUS="IN_PROGRESS"
while [[ "$STATUS" == "IN_PROGRESS" ]]; do
  if [[ -z "$TAIL_PID" ]] && aws "${AWS_ARGS[@]}" logs describe-log-streams \
      --log-group-name "$LOG_GROUP" --log-stream-name-prefix "$LOG_STREAM" \
      --query 'logStreams[0].logStreamName' --output text 2>/dev/null | grep -q "$LOG_STREAM"; then
    aws "${AWS_ARGS[@]}" logs tail "$LOG_GROUP" --log-stream-names "$LOG_STREAM" \
      --since 1h --follow --format short > >(tee "$TAIL_OUT") &
    TAIL_PID=$!
  fi
  sleep 10
  STATUS="$(build_field "$BUILD_ID" "b.get('buildStatus','IN_PROGRESS')")"
done
for _ in $(seq 1 18); do
  grep -q 'Phase complete: UPLOAD_ARTIFACTS' "$TAIL_OUT" 2>/dev/null && break
  sleep 5
done
cleanup
TAIL_PID=""

echo ""
echo "==> Build $BUILD_ID finished: $STATUS"
if [[ "$STATUS" == "SUCCEEDED" && "$MODE" == "diff" ]]; then
  echo "    Review the diff above, then deploy exactly this commit with:"
  echo "    scripts/deploy-cloud.sh --profile $PROFILE --mode deploy --diff-build $BUILD_ID"
fi
[[ "$STATUS" == "SUCCEEDED" ]]
