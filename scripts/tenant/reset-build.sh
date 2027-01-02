#!/usr/bin/env bash
# #2394 — body of a buildspec-test-reset.yml build. See that file for inputs.
set -euo pipefail

fail() { echo "reset: $*" >&2; exit 2; }

[[ -n "${RESET_ALLOWED_TENANTS:-}" ]] || fail "RESET_ALLOWED_TENANTS is not set on the project"
[[ -n "${SEED_BUCKET:-}" ]] || fail "SEED_BUCKET is not set on the project"
[[ "${TENANT_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail "TENANT_ID must be a lowercase tenant UUID"
[[ -n "${CONFIRM_NAME:-}" ]] || fail "CONFIRM_NAME (the tenant name, exactly) is required"
[[ ",${RESET_ALLOWED_TENANTS}," == *",${TENANT_ID},"* ]] || fail "this tenant is not on the reset list"

seed="$(mktemp -d)"
aws s3 cp --recursive --only-show-errors "s3://${SEED_BUCKET}/seeds/${TENANT_ID}/" "$seed/"
[[ -n "$(ls -A "$seed")" ]] || fail "no seed stored for this tenant"

args=(--tenant "$TENANT_ID" --confirm-name "$CONFIRM_NAME" --seed "$seed")
if [[ "$(echo "${DRY_RUN:-true}" | tr '[:upper:]' '[:lower:]')" == "false" ]]; then
  args+=(--execute)
fi
# demo-reset prints per-table counts; the tenant id stays out of the log.
npx tsx scripts/tenant/demo-reset.ts "${args[@]}" 2>&1 | sed "s/${TENANT_ID}/<tenant>/g"
