#!/usr/bin/env bash
set -euo pipefail

# Read-only AWS production monitoring & boundary verification check.
# Designed for the `EdForgeAgentProdMonitorReadOnly` IAM policy (zero writes,
# zero PII reads, zero prod secrets reads — DR-007, DR-021, DR-027, Red Lines 1-3).
#
# Checks:
#   1. Caller identity sanity (prints sanitized ARN role/user suffix only — no account ID).
#   2. Security boundary verification: confirms AccessDenied on prod SSM & DDB Scan.
#   3. Lambda SQS EventSourceMappings (catches disabled triggers like #1522!).
#   4. CloudWatch Alarms state & budget count (cap = 10 per alarm-budget.ts).
#   5. SQS queue approximate message & DLQ counts.
#   6. Month-to-date AWS Cost Explorer spend summary (DR-007).
#
# Usage:
#   bash scripts/operations/aws-monitor-check.sh [--profile <monitor-profile>] [--region <region>]
#   bash scripts/operations/aws-monitor-check.sh --self-test

AWS_PROFILE_ARG=""
AWS_REGION_ARG=""
RUN_SELF_TEST="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) AWS_PROFILE_ARG="${2:-}"; shift 2 ;;
    --region) AWS_REGION_ARG="${2:-}"; shift 2 ;;
    --self-test) RUN_SELF_TEST="true"; shift ;;
    -h|--help)
      echo "Usage: aws-monitor-check.sh [--profile <monitor-profile>] [--region <region>] [--self-test]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ "$RUN_SELF_TEST" == "true" ]]; then
  command -v aws >/dev/null 2>&1 || { echo "FAIL: aws CLI missing" >&2; exit 1; }
  command -v jq >/dev/null 2>&1 || { echo "FAIL: jq missing" >&2; exit 1; }
  # Verify script contains zero write/data-read AWS calls except explicit negative boundary tests
  if grep -E 'dynamodb (put-item|update-item|delete-item|query|get-item)|cloudformation (create|update|delete)-stack|lambda (invoke|update-)' "$0" >/dev/null; then
    echo "FAIL: forbidden write/PII AWS call found in monitor script" >&2
    exit 1
  fi
  echo "aws-monitor-check self-test OK (aws + jq present, read-only invariant verified)."
  exit 0
fi

AWS_BASE=(aws)
[[ -n "$AWS_PROFILE_ARG" ]] && AWS_BASE+=(--profile "$AWS_PROFILE_ARG")
[[ -n "$AWS_REGION_ARG" ]] && AWS_BASE+=(--region "$AWS_REGION_ARG")

echo "==> 1. Identity check (account ID redacted per DR-021)"
IDENTITY_ARN="$("${AWS_BASE[@]}" sts get-caller-identity --query Arn --output text)"
echo "    principal: ${IDENTITY_ARN##*:}"

echo "==> 2. Boundary verification (must return AccessDenied)"
if "${AWS_BASE[@]}" ssm get-parameters-by-path --path /edforge/prod --max-results 1 >/dev/null 2>&1; then
  echo "    WARN: prod SSM read succeeded — tighten IAM policy immediately!" >&2
  exit 1
else
  echo "    OK: /edforge/prod/* SSM read denied."
fi

FIRST_TABLE="$("${AWS_BASE[@]}" dynamodb list-tables --max-items 1 --query 'TableNames[0]' --output text 2>/dev/null || true)"
if [[ -n "$FIRST_TABLE" && "$FIRST_TABLE" != "None" ]]; then
  if "${AWS_BASE[@]}" dynamodb scan --table-name "$FIRST_TABLE" --max-items 1 >/dev/null 2>&1; then
    echo "    WARN: DynamoDB Scan succeeded on ${FIRST_TABLE} — tighten IAM policy immediately!" >&2
    exit 1
  else
    echo "    OK: DynamoDB Scan denied (zero PII read)."
  fi
fi

echo "==> 3. Lambda EventSourceMappings (SQS trigger health — #1522 check)"
"${AWS_BASE[@]}" lambda list-event-source-mappings --output json \
  | jq -r '
    (.EventSourceMappings // []) as $m
    | "    total mappings: \($m | length)",
      ($m[] | "    - \(.FunctionArn | split(":") | last): state=\(.State) batch=\(.BatchSize) source=\(.EventSourceArn | split(":") | last)")
  '

echo "==> 4. CloudWatch Alarms (budget cap = 10)"
"${AWS_BASE[@]}" cloudwatch describe-alarms --output json \
  | jq -r '
    (.MetricAlarms // []) as $a
    | "    total metric alarms: \($a | length)/10",
      ($a[] | "    - \(.AlarmName): state=\(.StateValue)")
  '

echo "==> 5. SQS Queue Depths (visible + in-flight)"
for qurl in $("${AWS_BASE[@]}" sqs list-queues --query 'QueueUrls[]' --output text 2>/dev/null || true); do
  [[ -z "$qurl" || "$qurl" == "None" ]] && continue
  qname="${qurl##*/}"
  attrs="$("${AWS_BASE[@]}" sqs get-queue-attributes --queue-url "$qurl" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible --output json)"
  vis="$(echo "$attrs" | jq -r '.Attributes.ApproximateNumberOfMessages // "0"')"
  inflight="$(echo "$attrs" | jq -r '.Attributes.ApproximateNumberOfMessagesNotVisible // "0"')"
  echo "    - ${qname}: visible=${vis} in_flight=${inflight}"
done

echo "==> 6. Cost Explorer MTD (USD, DR-007)"
START_DATE="$(date -u +%Y-%m-01)"
END_DATE="$(date -u -d '+1 day' +%Y-%m-%d)"
if "${AWS_BASE[@]}" ce get-cost-and-usage --region us-east-1 \
  --time-period "Start=${START_DATE},End=${END_DATE}" \
  --granularity MONTHLY --metrics UnblendedCost --output json 2>/dev/null \
  | jq -r '.ResultsByTime[] | "    \(.TimePeriod.Start)..\(.TimePeriod.End): $\(.Total.UnblendedCost.Amount) \(.Total.UnblendedCost.Unit)"'; then
  true
else
  echo "    (Cost Explorer unavailable or permission not enabled yet)"
fi
