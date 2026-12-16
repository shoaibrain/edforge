#!/usr/bin/env bash
#
# Deploy the BASIC stacks into Floci, a free local AWS emulator, and wire the
# few places where it differs from AWS. Never talks to real AWS: credentials
# are forced to Floci's fake account and every endpoint points at Floci.
#
#   scripts/floci/up.sh             fresh emulator, build, synth, deploy
#   scripts/floci/up.sh --enforce   then restart Floci with IAM enforcement on
#
# Needs: docker (with compose), node 22, aws CLI, python3. See scripts/floci/README.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$REPO_ROOT/scripts/floci"
OUT="${FLOCI_CDK_OUT:-/tmp/edforge-floci-cdk.out}"
export FLOCI_URL="${FLOCI_URL:-http://localhost:4566}"
STACKS=(shared-infra-stack controlplane-stack core-appplane-stack tenant-template-stack-basic)

# shellcheck source=./env.sh
source "$HERE/env.sh"

compose() { docker compose -f "$HERE/docker-compose.yml" "$@"; }
wait_up() { until curl -sf "$FLOCI_URL/_floci/health" >/dev/null; do sleep 0.5; done; }

if [[ "${1:-}" == "--enforce" ]]; then
  FLOCI_IAM_ENFORCEMENT=true compose up -d --force-recreate floci >/dev/null
  wait_up
  echo "==> Floci restarted with IAM enforcement on (state kept)"
  exit 0
fi

echo "==> Floci: fresh start"
compose down -v >/dev/null 2>&1 || true
FLOCI_IAM_ENFORCEMENT=false compose up -d floci >/dev/null
wait_up

echo "==> Lambda bundles + service-info.json"
for svc in identity academics finance; do
  bash "$REPO_ROOT/scripts/build-lambda.sh" "$svc" 2>&1 | grep -E "error TS|FATAL" && exit 1 || true
done
bash "$REPO_ROOT/scripts/build-sharp-layer.sh" >/dev/null
(cd "$REPO_ROOT/server" && sed "s/<REGION>/$CDK_DEFAULT_REGION/g; s/<ACCOUNT_ID>/$CDK_DEFAULT_ACCOUNT/g" service-info.txt > lib/service-info.json)

echo "==> cdk synth"
cd "$REPO_ROOT/server"
# Floci runs every function on the host architecture, so arm64 asset builds run natively.
CDK_DOCKER="$HERE/docker-no-platform.sh" npx cdk synth --all -o "$OUT" -q --no-notices >/dev/null

# Floci does not substitute REST API stage variables in integration URIs; the
# service function names are deterministic, so inline them in the API asset.
grep -rl 'stageVariables.identityFn' "$OUT" --include='*.json' | while read -r f; do
  perl -pi -e 's/\$\{stageVariables\.(identity|academics|finance)Fn\}/edforge-$1-basic-api/g; s/\$\{stageVariables\.analyticsFn\}/edforge-analytics-api/g' "$f"
done

echo "==> cdk bootstrap + deploy (${STACKS[*]})"
npx cdk bootstrap "aws://$CDK_DEFAULT_ACCOUNT/$CDK_DEFAULT_REGION" --app "$OUT" --no-notices >/dev/null
npx cdk deploy "${STACKS[@]}" --exclusively --app "$OUT" --require-approval never --no-notices 2>&1 | grep -E "✅|❌|FAILED"

echo "==> post-deploy wiring"
bash "$HERE/wire.sh"
echo "==> ready. Next: bash scripts/floci/smoke-cross-tenant.sh"
floci_fidelity_note
