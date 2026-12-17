#!/usr/bin/env bash
# Negative token-vending test (#1969), Floci only, run with IAM enforcement on
# (up.sh --enforce). For each service, a probe function running as that
# service's Lambda role takes the service's ABAC role tagged tenant=A, as the
# token vending machine does, and must be refused tenant B's partition while
# reaching A's own. Needs $FLOCI_STATE/tenants.env from onboard.sh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
# shellcheck source=/dev/null
source "$FLOCI_STATE/tenants.env"
fail=0
role() { aws iam list-roles --query "Roles[?starts_with(RoleName,'tenant-template-stack-basic-$1$2')].Arn" --output text; }
(cd "$HERE/tvm-probe" && rm -f "$FLOCI_STATE/tvm-probe.zip" && zip -q "$FLOCI_STATE/tvm-probe.zip" handler.py)

for svc in identity academics finance; do
  fn="floci-tvm-probe-$svc"
  aws lambda delete-function --function-name "$fn" >/dev/null 2>&1 || true
  aws lambda create-function --function-name "$fn" --runtime python3.13 --handler handler.handler \
    --role "$(role "$svc" LambdaRole)" --zip-file "fileb://$FLOCI_STATE/tvm-probe.zip" --timeout 30 >/dev/null
  aws lambda wait function-active --function-name "$fn" 2>/dev/null || sleep 3
  payload=$(printf '{"abacRoleArn":"%s","tenant":"%s","other":"%s","table":"edforge-%s-basic"}' \
    "$(role "$svc" ABACRole)" "$TENANT_A" "$TENANT_B" "$svc")
  printf '%s' "$payload" > "$FLOCI_STATE/tvm-payload.json"
  aws lambda invoke --function-name "$fn" --payload "fileb://$FLOCI_STATE/tvm-payload.json" "$FLOCI_STATE/tvm-$svc.json" >/dev/null
  python3 - "$svc" "$FLOCI_STATE/tvm-$svc.json" <<'PY' || fail=1
import json, sys
svc, got = sys.argv[1], json.load(open(sys.argv[2]))
want = {"ownGet": "allowed", "ownQuery": "allowed", "otherGet": "AccessDeniedException",
        "otherQuery": "AccessDeniedException", "otherPut": "AccessDeniedException",
        "otherDelete": "AccessDeniedException"}
bad = 0
for k, v in want.items():
    ok = got.get(k) == v
    bad |= not ok
    print(f"{'ok  ' if ok else 'FAIL'}  {svc}: tenant A's scoped client, {k} -> {got.get(k)}")
sys.exit(bad)
PY
  aws lambda delete-function --function-name "$fn" >/dev/null
done
exit $fail
