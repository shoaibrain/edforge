#!/usr/bin/env bash
# Starts a deploy-runner diff or run on the owner's relayed approval.
# Needs only curl (>= 7.75) and the trigger user's keys in the environment:
#   EDFORGE_DEPLOY_TRIGGER_KEY_ID, EDFORGE_DEPLOY_TRIGGER_SECRET
# The key can do one thing: lambda:InvokeFunction on the webhook function, which
# allows only `main`, allowlisted stacks, no IAM/DDB allow flags, and posts the
# approval quote and every step on the control issue.
#
#   agent-trigger.sh --requester "<thread name>" --approval "<owner's words>" \
#     --command "/deploy diff tenant-template-stack-basic main"
#   agent-trigger.sh ... --command "/deploy run tenant-template-stack-basic <diff build id>"
set -euo pipefail

REGION="${EDFORGE_DEPLOY_REGION:-ap-south-1}"
FUNCTION="${EDFORGE_DEPLOY_TRIGGER_FUNCTION:-edforge-deploy-runner-webhook-prod}"
requester="" approval="" command=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --requester) requester="${2:-}"; shift 2 ;;
    --approval) approval="${2:-}"; shift 2 ;;
    --command) command="${2:-}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
for v in requester approval command; do
  [[ -n "${!v}" ]] || { echo "missing --$v" >&2; exit 2; }
done
: "${EDFORGE_DEPLOY_TRIGGER_KEY_ID:?set EDFORGE_DEPLOY_TRIGGER_KEY_ID}"
: "${EDFORGE_DEPLOY_TRIGGER_SECRET:?set EDFORGE_DEPLOY_TRIGGER_SECRET}"

payload="$(python3 -I -c 'import json,sys; print(json.dumps({"agentTrigger":{"requester":sys.argv[1],"approval":sys.argv[2],"command":sys.argv[3]}}))' "$requester" "$approval" "$command")"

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
