#!/usr/bin/env bash
# Cross-tenant isolation suite (#1969) on Floci, after up.sh has deployed.
#  1. IAM enforcement off: onboard tenants A and B, run the 8 smoke checks,
#     then sweep every route in the tenant API spec with A's token and B's ids.
#  2. IAM enforcement on: the negative token-vending test for each service.
# The sweep runs with enforcement off because Floci 2.7.0 also checks the table
# ARN on an index query, unlike AWS, so under enforcement the services' GSI
# reads are refused (FIDELITY.md). Exits 1 if any part fails.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
export FLOCI_SUITE=1
fail=0
part() { echo; echo "==> $1"; shift; "$@" || fail=1; }

part "IAM enforcement off" bash "$HERE/up.sh" --no-enforce
part "smoke checks" bash "$HERE/smoke-cross-tenant.sh"
part "route sweep (tenant A's token, tenant B's ids)" \
  bash -c "source '$FLOCI_STATE/tenants.env' && cd '$REPO_ROOT' && npx tsx scripts/floci/cross-tenant-routes.ts"
part "IAM enforcement on" bash "$HERE/up.sh" --enforce
part "negative token-vending test" bash "$HERE/tvm-negative.sh"

floci_fidelity_note
echo
[[ $fail == 0 ]] && echo "PASS  cross-tenant isolation suite" || echo "FAIL  cross-tenant isolation suite"
exit $fail
