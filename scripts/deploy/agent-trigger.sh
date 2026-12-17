#!/usr/bin/env bash
# Starts a read-only deploy-runner DIFF of main, a read-only inspect, or (DR-059) a run
# that the owner approved with `/deploy approve <diff build id>` on the control issue.
# Without that approval an agent never starts a run: it reads the diff, then gives the
# owner the `/deploy run` line to post.
# Needs only curl (>= 7.75) and the trigger user's keys in the environment:
#   EDFORGE_DEPLOY_TRIGGER_KEY_ID, EDFORGE_DEPLOY_TRIGGER_SECRET
# The key can do one thing: lambda:InvokeFunction on the webhook function, which
# allows `diff` of `main` for allowlisted stacks (no IAM/DDB allow flags), `inspect
# dlq|tables|alarms|errors|dlq-history|cost|logs`, and an approved function-code-only `run`; it posts the trail on
# the control issue.
#
#   agent-trigger.sh --requester "<thread name>" \
#     --command "/deploy diff tenant-template-stack-basic main"
set -euo pipefail

REGION="${EDFORGE_DEPLOY_REGION:-ap-south-1}"
FUNCTION="${EDFORGE_DEPLOY_TRIGGER_FUNCTION:-edforge-deploy-runner-webhook-prod}"
requester="" command=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --requester) requester="${2:-}"; shift 2 ;;
    --command) command="${2:-}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
for v in requester command; do
  [[ -n "${!v}" ]] || { echo "missing --$v" >&2; exit 2; }
done
: "${EDFORGE_DEPLOY_TRIGGER_KEY_ID:?set EDFORGE_DEPLOY_TRIGGER_KEY_ID}"
: "${EDFORGE_DEPLOY_TRIGGER_SECRET:?set EDFORGE_DEPLOY_TRIGGER_SECRET}"

payload="$(python3 -I -c 'import json,sys; print(json.dumps({"agentTrigger":{"requester":sys.argv[1],"command":sys.argv[2]}}))' "$requester" "$command")"

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
code="$(curl -sS -o "$out" -w '%{http_code}' -X POST \
  --user "${EDFORGE_DEPLOY_TRIGGER_KEY_ID}:${EDFORGE_DEPLOY_TRIGGER_SECRET}" \
  --aws-sigv4 "aws:amz:${REGION}:lambda" \
  -H 'content-type: application/json' \
  --data "$payload" \
  "https://lambda.${REGION}.amazonaws.com/2015-03-31/functions/${FUNCTION}/invocations")"
echo "invoke http=${code}"
cat "$out"; echo
[[ "$code" == "200" ]] || exit 1
# statusCode 202 = started; anything else is a refusal (reason is on the control issue).
python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r.get("statusCode")==202 else 1)' "$out"
