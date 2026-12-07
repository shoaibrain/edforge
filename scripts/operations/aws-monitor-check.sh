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
#   3b. DynamoDB table health for edforge-* tables: not ACTIVE, KMS key
#       inaccessible, or archived prints table_health=UNHEALTHY (#1522). A
#       principal without DescribeTable gets a "skipped" line, never a failure.
#   4. CloudWatch Alarms state & budget count (cap = 10 per alarm-budget.ts).
#   5. SQS queue approximate message & DLQ counts.
#   6. Month-to-date AWS Cost Explorer spend summary (DR-007; portable macOS + Linux).
#   7. Optional (--dlq-logs): Redacted CloudWatch Logs Insights summary for
#      /aws/lambda/edforge-analytics-aggregator (24h & 14d; msg + detailType only, zero PII).
#
# Usage:
#   bash scripts/operations/aws-monitor-check.sh [--profile <monitor-profile>] [--region <region>] [--dlq-logs]
#   bash scripts/operations/aws-monitor-check.sh --self-test

AWS_PROFILE_ARG=""
AWS_REGION_ARG=""
RUN_DLQ_LOGS="false"
RUN_SELF_TEST="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) AWS_PROFILE_ARG="${2:-}"; shift 2 ;;
    --region) AWS_REGION_ARG="${2:-}"; shift 2 ;;
    --dlq-logs) RUN_DLQ_LOGS="true"; shift ;;
    --self-test) RUN_SELF_TEST="true"; shift ;;
    -h|--help)
      echo "Usage: aws-monitor-check.sh [--profile <monitor-profile>] [--region <region>] [--dlq-logs] [--self-test]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

compute_mtd_window() {
  python3 -c '
from datetime import datetime, timedelta, timezone
now = datetime.now(timezone.utc)
start = now.replace(day=1).strftime("%Y-%m-%d")
end = (now + timedelta(days=1)).strftime("%Y-%m-%d")
print(start, end)
'
}

# describe-table JSON -> "table_health=OK" or "table_health=UNHEALTHY <reasons>".
TABLE_HEALTH_JQ='.Table as $t
  | [ (if ($t.TableStatus // "") != "ACTIVE" then "status=\($t.TableStatus)" else empty end),
      (if $t.SSEDescription.InaccessibleEncryptionDateTime then "kms_inaccessible_since=\($t.SSEDescription.InaccessibleEncryptionDateTime)" else empty end),
      (if $t.ArchivalSummary then "archived=\($t.ArchivalSummary.ArchivalReason // "yes")" else empty end) ] as $r
  | if ($r | length) == 0 then "table_health=OK" else "table_health=UNHEALTHY \($r | join(" "))" end'

if [[ "$RUN_SELF_TEST" == "true" ]]; then
  command -v aws >/dev/null 2>&1 || { echo "FAIL: aws CLI missing" >&2; exit 1; }
  command -v jq >/dev/null 2>&1 || { echo "FAIL: jq missing" >&2; exit 1; }
  command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 missing" >&2; exit 1; }
  # Verify portable date helper works identically on macOS BSD and GNU Linux
  read -r TEST_START TEST_END < <(compute_mtd_window)
  [[ "$TEST_START" =~ ^[0-9]{4}-[0-9]{2}-01$ ]] || { echo "FAIL: invalid START_DATE: $TEST_START" >&2; exit 1; }
  [[ "$TEST_END" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "FAIL: invalid END_DATE: $TEST_END" >&2; exit 1; }
  # Verify script contains zero write/data-read AWS calls except explicit negative boundary tests
  if grep -E 'dynamodb (put-item|update-item|delete-item|query|get-item)|cloudformation (create|update|delete)-stack|lambda (invoke|update-)|sqs (send-message|delete-message|purge-queue)' "$0" >/dev/null; then
    echo "FAIL: forbidden write/PII AWS call found in monitor script" >&2
    exit 1
  fi
  # Table-health classifier fixtures (#1522).
  check_table_health_fixture() {
    local want="$1" json="$2" got
    got="$(jq -r "$TABLE_HEALTH_JQ" <<< "$json")"
    [[ "$got" == "$want" ]] || { echo "FAIL: table health for ${json} -> '${got}', want '${want}'" >&2; exit 1; }
  }
  check_table_health_fixture 'table_health=OK' '{"Table":{"TableStatus":"ACTIVE","SSEDescription":{"Status":"ENABLED"}}}'
  check_table_health_fixture 'table_health=UNHEALTHY status=INACCESSIBLE_ENCRYPTION_CREDENTIALS kms_inaccessible_since=2026-10-06T00:00:00Z' \
    '{"Table":{"TableStatus":"INACCESSIBLE_ENCRYPTION_CREDENTIALS","SSEDescription":{"Status":"UPDATING","InaccessibleEncryptionDateTime":"2026-10-06T00:00:00Z"}}}'
  check_table_health_fixture 'table_health=UNHEALTHY status=ARCHIVED archived=INACCESSIBLE_ENCRYPTION_CREDENTIALS' \
    '{"Table":{"TableStatus":"ARCHIVED","ArchivalSummary":{"ArchivalReason":"INACCESSIBLE_ENCRYPTION_CREDENTIALS"}}}'
  check_table_health_fixture 'table_health=UNHEALTHY status=UPDATING' '{"Table":{"TableStatus":"UPDATING"}}'
  echo "aws-monitor-check self-test OK (aws + jq + python3 present, portable date window ${TEST_START}..${TEST_END}, read-only invariant verified, table-health classifier verified)."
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

echo "==> 3b. DynamoDB table health (edforge-* — #1522 account-suspension check)"
if TABLES="$("${AWS_BASE[@]}" dynamodb list-tables --output json 2>/dev/null)"; then
  for table in $(jq -r '.TableNames[] | select(startswith("edforge-"))' <<< "$TABLES"); do
    if desc="$("${AWS_BASE[@]}" dynamodb describe-table --table-name "$table" --output json 2>/dev/null)"; then
      echo "    - ${table}: $(jq -r "$TABLE_HEALTH_JQ" <<< "$desc")"
    else
      echo "    - ${table}: skipped (describe-table not permitted)"
    fi
  done
else
  echo "    skipped (list-tables not permitted)"
fi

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
read -r START_DATE END_DATE < <(compute_mtd_window)
if "${AWS_BASE[@]}" ce get-cost-and-usage --region us-east-1 \
  --time-period "Start=${START_DATE},End=${END_DATE}" \
  --granularity MONTHLY --metrics UnblendedCost --output json 2>/dev/null \
  | jq -r '.ResultsByTime[] | "    \(.TimePeriod.Start)..\(.TimePeriod.End): $\(.Total.UnblendedCost.Amount) \(.Total.UnblendedCost.Unit)"'; then
  true
else
  echo "    (Cost Explorer unavailable or permission not enabled yet)"
fi

run_cw_insights_summary() {
  local label="$1"
  local hours="$2"
  local log_group="/aws/lambda/edforge-analytics-aggregator"
  local now_epoch start_epoch qid status res
  now_epoch="$(python3 -c 'import time; print(int(time.time()))')"
  start_epoch="$(( now_epoch - hours * 3600 ))"

  # Strictly aggregates msg + detailType + level only (zero tenantId/userId/eventId).
  local query='fields level, msg, detailType | filter level in ["warn", "error"] or msg like /DLQ|ResourceNotFound|AccessDenied|Error/i | stats count() as hits by level, msg, detailType | sort hits desc | limit 15'

  qid="$("${AWS_BASE[@]}" logs start-query \
    --log-group-name "$log_group" \
    --start-time "$start_epoch" \
    --end-time "$now_epoch" \
    --query-string "$query" \
    --query queryId --output text 2>/dev/null || true)"
  if [[ -z "$qid" || "$qid" == "None" ]]; then
    echo "    [${label}] log group ${log_group} unavailable or empty"
    return 0
  fi

  for _ in $(seq 1 15); do
    res="$("${AWS_BASE[@]}" logs get-query-results --query-id "$qid" --output json)"
    status="$(echo "$res" | jq -r '.status')"
    [[ "$status" == "Complete" || "$status" == "Failed" || "$status" == "Cancelled" ]] && break
    sleep 1
  done

  echo "    [${label}] status=${status}:"
  echo "$res" | jq -r '
    (.results // []) as $r
    | if ($r | length) == 0 then
        "      (no warn/error/DLQ log entries in window)"
      else
        $r[] | (map({(.field): .value}) | add)
        | "      hits=\(.hits // "0") level=\(.level // "-") detailType=\(.detailType // "-") msg=\(.msg // "-")"
      end
  '
}

if [[ "$RUN_DLQ_LOGS" == "true" ]]; then
  echo "==> 7. Analytics Aggregator DLQ Root-Cause Logs (redacted, zero PII)"
  run_cw_insights_summary "last 24h" 24
  run_cw_insights_summary "last 14d" 336
fi
