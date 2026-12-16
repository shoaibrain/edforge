#!/usr/bin/env bash
# Read-only inspection for the deploy runner's MODE=inspect build (DR-059).
#   scripts/deploy/inspect.sh dlq|tables|alarms
# Prints counts and resource names only, one fact per line, never item data:
#   dlq     visible and in-flight messages of every queue whose name looks like a dead-letter queue
#   tables  status and item count of each edforge-* table and of each of its indexes
#   alarms  every CloudWatch alarm currently in ALARM
# The runner role holds sqs:ListQueues/GetQueueAttributes, cloudwatch:DescribeAlarms,
# dynamodb:ListTables/DescribeTable (edforge-* only) and an explicit deny on item reads.
# DescribeTable item counts are refreshed by DynamoDB about every six hours.
set -euo pipefail

check="${1:-}"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
[[ -n "$REGION" ]] || { echo "AWS_REGION is not set" >&2; exit 2; }
export AWS_DEFAULT_REGION="$REGION"

case "$check" in
  dlq)
    urls="$(aws sqs list-queues --queue-name-prefix edforge --output json)"
    printf '%s' "$urls" | python3 -I -c '
import json, re, subprocess, sys
urls = (json.load(sys.stdin) or {}).get("QueueUrls") or []
n = 0
for url in sorted(urls):
    name = url.rsplit("/", 1)[-1]
    if not re.search(r"(dlq|dead)", name, re.I) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", name):
        continue
    out = subprocess.run(["aws", "sqs", "get-queue-attributes", "--queue-url", url, "--attribute-names",
                          "ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "--output", "json"],
                         check=True, capture_output=True, text=True).stdout
    a = (json.loads(out) or {}).get("Attributes", {})
    vis = a.get("ApproximateNumberOfMessages", "?")
    fly = a.get("ApproximateNumberOfMessagesNotVisible", "?")
    print(f"queue {name} visible={vis} inflight={fly}")
    n += 1
print(f"dead-letter queues checked={n}")
'
    ;;
  tables)
    names="$(aws dynamodb list-tables --output json)"
    printf '%s' "$names" | python3 -I -c '
import json, re, subprocess, sys
tables = [t for t in (json.load(sys.stdin) or {}).get("TableNames", []) if re.fullmatch(r"edforge-[A-Za-z0-9_.-]{1,80}", t)]
print("item counts refresh about every 6 hours")
for t in sorted(tables):
    out = subprocess.run(["aws", "dynamodb", "describe-table", "--table-name", t, "--output", "json"],
                         check=True, capture_output=True, text=True).stdout
    d = json.loads(out)["Table"]
    status = d.get("TableStatus", "?")
    items = d.get("ItemCount", "?")
    print(f"table {t} status={status} items={items}")
    for g in d.get("GlobalSecondaryIndexes", []) or []:
        gname = g.get("IndexName", "")
        if re.fullmatch(r"[A-Za-z0-9_.-]{1,60}", gname):
            gstatus = g.get("IndexStatus", "?")
            gitems = g.get("ItemCount", "?")
            print(f"gsi {t} {gname} status={gstatus} items={gitems}")
'
    ;;
  alarms)
    aws cloudwatch describe-alarms --state-value ALARM --output json | python3 -I -c '
import json, re, sys
names = sorted(a["AlarmName"] for a in (json.load(sys.stdin) or {}).get("MetricAlarms", []))
print(f"alarms in ALARM={len(names)}")
for n in names:
    if re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", n):
        print(f"alarm {n}")
'
    ;;
  *)
    echo "usage: inspect.sh dlq|tables|alarms" >&2
    exit 2
    ;;
esac
