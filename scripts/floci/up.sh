#!/usr/bin/env bash
#
# Deploy the BASIC stacks into Floci, a free local AWS emulator, and wire the
# few places where it differs from AWS. Never talks to real AWS: credentials
# are forced to Floci's fake account and every endpoint points at Floci.
#
#   scripts/floci/up.sh             fresh emulator, build, synth, deploy
#   scripts/floci/up.sh --enforce   then restart Floci with IAM enforcement on
#   scripts/floci/up.sh --no-enforce  restart with it off again
#
# Needs: docker, node 22, aws CLI, python3. See scripts/floci/README.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$REPO_ROOT/scripts/floci"
OUT="${FLOCI_CDK_OUT:-/tmp/edforge-floci-cdk.out}"
export FLOCI_URL="${FLOCI_URL:-http://localhost:4566}"
STACKS=(shared-infra-stack controlplane-stack core-appplane-stack tenant-template-stack-basic)

# shellcheck source=./env.sh
source "$HERE/env.sh"

NET="${FLOCI_NETWORK:-floci_default}"
# Plain docker, so the only container tool needed is the docker CLI. TLS: cfn-response
# handlers PUT to https on 443 and Cognito issues tokens as https://floci:4566/<pool>.
# External layer ARNs: SBT attaches AWS's public Powertools layer (wire.sh swaps it).
# Private JWT targets: the control-plane JWT authorizer fetches JWKS from floci.
# DNS spoof: every *.amazonaws.com name a Lambda resolves points at Floci.
floci_start() { # IAM enforcement true|false
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
  docker rm -f floci >/dev/null 2>&1 || true
  # The second alias lets cdk publish to the asset bucket by virtual-hosted S3 name
  # when Floci is reached as http://floci:4566 (Cloud Build) rather than localhost.
  docker run -d --name floci --network "$NET" --network-alias floci \
    --network-alias "cdk-hnb659fds-assets-$CDK_DEFAULT_ACCOUNT-$CDK_DEFAULT_REGION.floci" -p 4566:4566 \
    -v /var/run/docker.sock:/var/run/docker.sock -v floci-data:/app/data \
    -e FLOCI_STORAGE_MODE=persistent -e FLOCI_SERVICES_DOCKER_NETWORK="$NET" \
    -e FLOCI_HOSTNAME=floci -e FLOCI_BASE_URL=http://floci:4566 \
    -e FLOCI_TLS_ENABLED=true \
    -e FLOCI_SERVICES_LAMBDA_ACCEPT_EXTERNAL_LAYER_ARNS=true \
    -e FLOCI_SECURITY_ALLOW_PRIVATE_JWT_TARGETS=true \
    -e FLOCI_DNS_SPOOF_AWS_ENDPOINTS=true \
    -e FLOCI_SERVICES_IAM_ENFORCEMENT_ENABLED="$1" \
    "floci/floci:${FLOCI_VERSION:-2.7.0}" >/dev/null
}
wait_up() { until curl -sf "$FLOCI_URL/_floci/health" >/dev/null; do sleep 0.5; done; }

if [[ "${1:-}" == "--enforce" || "${1:-}" == "--no-enforce" ]]; then
  on=$([[ "$1" == "--enforce" ]] && echo true || echo false)
  floci_start "$on"
  wait_up
  echo "==> Floci restarted with IAM enforcement $([[ $on == true ]] && echo on || echo off) (state kept)"
  exit 0
fi

echo "==> Floci: fresh start"
docker rm -f floci >/dev/null 2>&1 || true
docker volume rm floci-data >/dev/null 2>&1 || true
floci_start false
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
