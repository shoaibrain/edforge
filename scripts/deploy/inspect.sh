#!/usr/bin/env bash
# Read-only inspection for the deploy runner's MODE=inspect build (DR-059).
#   scripts/deploy/inspect.sh dlq|tables|alarms|errors|dlq-history
# Prints counts and resource names only, one fact per line, never item data:
#   dlq     visible and in-flight messages of every queue whose name looks like a dead-letter queue
#   tables  status and item count of each edforge-* table and of each of its indexes
#   alarms  every CloudWatch alarm currently in ALARM
#   dlq-history  messages sent to each dead-letter queue per day, last 14 days (metrics only, no message is received)
#   errors  Lambda invocations, errors and throttles, and API Gateway 4XX/5XX counts, last 60 minutes
# The runner role holds sqs:ListQueues/GetQueueAttributes, cloudwatch:DescribeAlarms,
# dynamodb:ListTables/DescribeTable (edforge-* only), cloudwatch:ListMetrics/GetMetricStatistics
# and an explicit deny on item reads. Metrics hold no request or tenant data.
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
# The control-issue comment keeps the first 40 lines, so every table line comes before any index line.
print(f"tables checked={len(tables)}; item counts refresh about every 6 hours")
gsi_lines = []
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
            gsi_lines.append(f"gsi {t} {gname} status={gstatus} items={gitems}")
for line in gsi_lines:
    print(line)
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
  dlq-history)
    python3 -I - <<'PY'
import datetime, json, re, subprocess

def aws(*args):
    out = subprocess.run(["aws", *args, "--output", "json"], check=True, capture_output=True, text=True).stdout
    return json.loads(out)

queues = set()
for m in aws("cloudwatch", "list-metrics", "--namespace", "AWS/SQS", "--metric-name", "NumberOfMessagesSent").get("Metrics", []):
    for d in m.get("Dimensions", []):
        if d.get("Name") == "QueueName" and re.fullmatch(r"edforge-[A-Za-z0-9_.-]{1,80}", d.get("Value", "")) and "dlq" in d["Value"]:
            queues.add(d["Value"])

end = datetime.datetime.now(datetime.timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) + datetime.timedelta(days=1)
start = end - datetime.timedelta(days=14)
lines = []
for q in sorted(queues):
    data = aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/SQS", "--metric-name", "NumberOfMessagesSent",
               "--dimensions", f"Name=QueueName,Value={q}", "--start-time", start.isoformat(), "--end-time", end.isoformat(),
               "--period", "86400", "--statistics", "Sum")
    for p in sorted(data.get("Datapoints", []), key=lambda p: str(p["Timestamp"]), reverse=True):
        total = int(p.get("Sum", 0))
        if total > 0:
            day = str(p["Timestamp"])[:10]
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                lines.append(f"sent {q} {day} messages={total}")
for line in lines[:30]:
    print(line)
print(f"dead-letter queues checked={len(queues)} days with messages={len(lines)} window=14d")
PY
    ;;
  errors)
    python3 -I - <<'PY'
import datetime, json, re, subprocess

def aws(*args):
    out = subprocess.run(["aws", *args, "--output", "json"], check=True, capture_output=True, text=True).stdout
    return json.loads(out)

def dim_values(namespace, metric, dim):
    found = set()
    for m in aws("cloudwatch", "list-metrics", "--namespace", namespace, "--metric-name", metric).get("Metrics", []):
        for d in m.get("Dimensions", []):
            if d.get("Name") == dim:
                found.add(d.get("Value", ""))
    return sorted(found)

end = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
start = end - datetime.timedelta(minutes=60)

def total(namespace, metric, dim, value):
    data = aws("cloudwatch", "get-metric-statistics", "--namespace", namespace, "--metric-name", metric,
               "--dimensions", f"Name={dim},Value={value}", "--start-time", start.isoformat(),
               "--end-time", end.isoformat(), "--period", "3600", "--statistics", "Sum")
    return int(sum(p.get("Sum", 0) for p in data.get("Datapoints", [])))

functions = [f for f in dim_values("AWS/Lambda", "Invocations", "FunctionName") if re.fullmatch(r"edforge-[A-Za-z0-9_.-]{1,80}", f)]
print("window=60m")
for f in functions[:30]:
    inv, err, thr = (total("AWS/Lambda", m, "FunctionName", f) for m in ("Invocations", "Errors", "Throttles"))
    print(f"lambda {f} invocations={inv} errors={err} throttles={thr}")
apis = [a for a in dim_values("AWS/ApiGateway", "5XXError", "ApiName") if re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", a)]
for a in apis[:10]:
    print(f"api {a} 4xx={total('AWS/ApiGateway', '4XXError', 'ApiName', a)} 5xx={total('AWS/ApiGateway', '5XXError', 'ApiName', a)}")
print(f"lambda functions checked={min(len(functions), 30)}")
PY
    ;;
  *)
    echo "usage: inspect.sh dlq|tables|alarms|errors|dlq-history" >&2
    exit 2
    ;;
esac
