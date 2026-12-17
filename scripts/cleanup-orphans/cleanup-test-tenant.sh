#!/usr/bin/env bash
# Sprint 0.5 T0.9d — Orchestrator composing T0.9a/b/c with layered safety.
#
# THROWAWAY ops script. Will be productized as Sprint 5 T5.11 with proper integration tests.
#
# Sequence:
#   1. assertNotProduction (EDFORGE_PROTECTED_TENANT_IDS refuse-list)
#   2. assertWhitelisted (must be listed in EDFORGE_CLEANUP_TENANT_IDS)
#   3. verify-sbt-state.sh — confirm SBT job ran successfully on this tenant
#   4. sweep-tenant-rows.ts (dry-run) — show expected delete counts
#   5. typed confirmation
#   6. sweep-tenant-rows.ts --apply
#   7. sweep-tenant-sns.ts --apply
#   8. final scan — should show zero orphans
#
# Usage:
#   ./scripts/cleanup-orphans/cleanup-test-tenant.sh <tenantId>            # dry-run
#   ./scripts/cleanup-orphans/cleanup-test-tenant.sh <tenantId> --apply    # destructive
#
# Tee output to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/ per repo convention (caller is responsible for tee).

set -uo pipefail

# ============================================================================
# Safety constants — DO NOT MODIFY
# ============================================================================

split_ids() { # trims each comma-separated id and drops empty ones
  local raw="$1" part
  IFS=',' read -r -a _parts <<< "$raw"
  for part in "${_parts[@]:-}"; do
    part="${part#"${part%%[![:space:]]*}"}"
    part="${part%"${part##*[![:space:]]}"}"
    [ -n "$part" ] && printf '%s\n' "$part"
  done
  return 0
}
PROTECTED_TENANTS=(); while IFS= read -r t; do PROTECTED_TENANTS+=("$t"); done < <(split_ids "${EDFORGE_PROTECTED_TENANT_IDS:-}")
ALLOWED_TENANTS=(); while IFS= read -r t; do ALLOWED_TENANTS+=("$t"); done < <(split_ids "${EDFORGE_CLEANUP_TENANT_IDS:-}")
if [ "${#PROTECTED_TENANTS[@]}" -eq 0 ]; then
  echo "EDFORGE_PROTECTED_TENANT_IDS is not set. It must list the production tenant ids (comma-separated) that must never be touched." >&2
  exit 2
fi
if [ "${#ALLOWED_TENANTS[@]}" -eq 0 ]; then
  echo "EDFORGE_CLEANUP_TENANT_IDS is not set. It must list the throwaway test tenant ids (comma-separated) this script may act on." >&2
  exit 2
fi
for p in "${PROTECTED_TENANTS[@]}"; do
  for a in "${ALLOWED_TENANTS[@]}"; do
    if [ "$p" = "$a" ]; then
      echo "A tenant id is in both EDFORGE_PROTECTED_TENANT_IDS and EDFORGE_CLEANUP_TENANT_IDS. Fix the lists before running." >&2
      exit 2
    fi
  done
done

# ============================================================================
# Args
# ============================================================================

tenantId="${1:-}"
apply_flag="${2:-}"

if [ -z "$tenantId" ]; then
  echo "Usage: $0 <tenantId> [--apply]" >&2
  exit 2
fi

for t in "${PROTECTED_TENANTS[@]}"; do
  if [ "$t" = "$tenantId" ]; then
    echo "REFUSED: tenantId is a protected production tenant. Aborting." >&2
    exit 3
  fi
done

found=0
for t in "${ALLOWED_TENANTS[@]}"; do
  if [ "$t" = "$tenantId" ]; then found=1; fi
done
if [ "$found" -ne 1 ]; then
  echo "REFUSED: tenantId $tenantId is not in test tenant whitelist." >&2
  exit 4
fi

apply=""
if [ "$apply_flag" = "--apply" ]; then
  apply="--apply"
fi

cd "$(dirname "$0")/../.."
SCRIPT_DIR="scripts/cleanup-orphans"

# ============================================================================
# Step 1: Verify SBT state
# ============================================================================
echo
echo "===================================================================="
echo "Step 1: Verify SBT job has marked $tenantId as deprovisioned"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/verify-sbt-state.ts" "$tenantId"
if [ $? -ne 0 ]; then
  echo "FAIL: SBT post-deprovision state is not clean. Run SBT deprovision first, then re-run this script." >&2
  exit 5
fi

# ============================================================================
# Step 2: Dry-run row sweep
# ============================================================================
echo
echo "===================================================================="
echo "Step 2: Dry-run row sweep across 5 tenant-data tables"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/sweep-tenant-rows.ts" "$tenantId"
if [ $? -ne 0 ]; then
  echo "FAIL: dry-run row sweep errored." >&2
  exit 6
fi

# ============================================================================
# Step 3: Dry-run SNS topic deletion
# ============================================================================
echo
echo "===================================================================="
echo "Step 3: Dry-run SNS topic deletion"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/sweep-tenant-sns.ts" "$tenantId"
if [ $? -ne 0 ]; then
  echo "FAIL: dry-run SNS sweep errored." >&2
  exit 7
fi

# ============================================================================
# Step 4: Branch on --apply
# ============================================================================
if [ -z "$apply" ]; then
  echo
  echo "===================================================================="
  echo "Dry-run complete. Re-run with --apply to actually delete."
  echo "===================================================================="
  exit 0
fi

# ============================================================================
# Step 5: Typed confirmation
# ============================================================================
echo
echo "===================================================================="
echo "DESTRUCTIVE OPERATION"
echo "===================================================================="
echo "About to delete all DDB rows + SNS topic for tenant: $tenantId"
echo "Type the tenantId exactly to confirm:"
read -r confirmed
if [ "$confirmed" != "$tenantId" ]; then
  echo "Confirmation did not match. Aborting." >&2
  exit 8
fi

# ============================================================================
# Step 6: Apply row sweep
# ============================================================================
echo
echo "===================================================================="
echo "Step 6: APPLYING row sweep"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/sweep-tenant-rows.ts" "$tenantId" --apply
if [ $? -ne 0 ]; then
  echo "FAIL: row sweep --apply errored. Some rows may remain." >&2
  exit 9
fi

# ============================================================================
# Step 7: Apply SNS deletion
# ============================================================================
echo
echo "===================================================================="
echo "Step 7: APPLYING SNS topic deletion"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/sweep-tenant-sns.ts" "$tenantId" --apply
if [ $? -ne 0 ]; then
  echo "FAIL: SNS --apply errored." >&2
  exit 10
fi

# ============================================================================
# Step 8: Final verification scan
# ============================================================================
echo
echo "===================================================================="
echo "Step 8: Final verification scan"
echo "===================================================================="
npx ts-node --compiler-options '{"module":"CommonJS","esModuleInterop":true}' --transpile-only "$SCRIPT_DIR/sweep-tenant-rows.ts" "$tenantId" 2>&1 | tee /tmp/final-verify.txt
# Check for any non-zero row counts in the dry-run output
if grep -E '\] [^0]\d* rows' /tmp/final-verify.txt > /dev/null 2>&1; then
  echo "FAIL: orphans detected after cleanup. Investigate." >&2
  exit 11
fi
echo "✓ No orphans detected. Cleanup complete for $tenantId."
