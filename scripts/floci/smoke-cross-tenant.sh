#!/usr/bin/env bash
# Cross-tenant smoke against Floci (after scripts/floci/up.sh).
# Onboards two tenants through the real control-plane path (registration API,
# EventBridge, provisioner, seeder), signs in each tenant admin, and checks
# that neither can read, list or change the other's school. Exits 1 on a leak.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
bash "$HERE/onboard.sh"
# shellcheck source=/dev/null
source "$FLOCI_STATE/tenants.env"
fail=0
check() { # label, expected, actual
  if [[ "$2" == "$3" ]]; then echo "ok    $1 ($3)"; else echo "FAIL  $1: expected $2, got $3"; fail=1; fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
codes() { curl -s -H "Authorization: Bearer $1" "$BASE/schools" | python3 -c 'import json,sys; print(",".join(sorted(i["schoolCode"] for i in json.load(sys.stdin)["items"])))'; }

check "A reads own school"         200 "$(status -H "Authorization: Bearer $TA" "$BASE/schools/$SA")"
check "A reads B's school"         404 "$(status -H "Authorization: Bearer $TA" "$BASE/schools/$SB")"
check "B reads A's school"         404 "$(status -H "Authorization: Bearer $TB" "$BASE/schools/$SA")"
check "A renames B's school"       404 "$(status -X PATCH -H "Authorization: Bearer $TA" -H 'content-type: application/json' "$BASE/schools/$SB" -d '{"name":"changed by A"}')"
check "A's school list"            SA01 "$(codes "$TA")"
check "B's school list"            SB01 "$(codes "$TB")"
check "no token"                   401 "$(status "$BASE/schools")"
check "token from another pool"    401 "$(status -H "Authorization: Bearer $CP_ID_TOKEN" "$BASE/schools")"
[[ -z "${FLOCI_SUITE:-}" ]] && floci_fidelity_note
exit $fail
