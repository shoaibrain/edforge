#!/usr/bin/env bash
# Onboard tenants A and B through the real control-plane path (registration API,
# EventBridge, provisioner, seeder), sign in each tenant admin and create one
# school per tenant. Writes the tokens and ids to $FLOCI_STATE/tenants.env for
# smoke-cross-tenant.sh and isolation-suite.sh. B's names carry a marker that
# must never appear in a response to A.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
PW='Floci-Local-1!'
mkdir -p "$FLOCI_STATE"

CP_API=$(aws apigatewayv2 get-apis --query "Items[?Name=='controlPlaneAPI'].ApiId" --output text)
CP_POOL=$(aws cognito-idp list-user-pools --max-results 20 --query "UserPools[?starts_with(Name,'controlplane')].Id" --output text)
CP_CLIENT=$(aws cognito-idp list-user-pool-clients --user-pool-id "$CP_POOL" --query "UserPoolClients[?contains(ClientName,'UserClient')].ClientId" --output text)
aws cognito-idp admin-set-user-password --user-pool-id "$CP_POOL" --username admin --password "$PW" --permanent
cp_auth() { aws cognito-idp initiate-auth --client-id "$CP_CLIENT" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=admin,PASSWORD=$PW" --query "AuthenticationResult.$1" --output text; }
ADMIN=$(cp_auth AccessToken)
cp_api() { curl -s -H "Host: $CP_API.execute-api.localhost.floci.io" -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' "$FLOCI_URL$1" "${@:2}"; }

RUN=$(date +%s)
MARK="xtleak${RUN}"
TENANT_A=$(python3 -c 'import uuid; print(uuid.uuid4())'); TENANT_B=$(python3 -c 'import uuid; print(uuid.uuid4())')
register() { # tenant id, label, name
  cp_api /tenant-registrations -X POST -d "{\"tenantId\":\"$1\",\"tenantData\":{\"tenantName\":\"$3\",\"email\":\"admin-$2-$RUN@example.com\",\"tier\":\"BASIC\",\"country\":\"NPL\",\"archetype\":\"PABSON\",\"tenantTag\":\"internal-dev\",\"prices\":[],\"useFederation\":\"false\",\"useEc2\":\"false\",\"useRProxy\":\"true\"},\"tenantRegistrationData\":{\"registrationStatus\":\"In progress\"}}" >/dev/null
}
register "$TENANT_A" a "Floci A $RUN"
register "$TENANT_B" b "Floci B $MARK"

POOL=$(aws cognito-idp list-user-pools --max-results 20 --query "UserPools[?starts_with(Name,'tenant-template')].Id" --output text)
CLIENT=$(aws cognito-idp list-user-pool-clients --user-pool-id "$POOL" --query "UserPoolClients[0].ClientId" --output text)
token() {
  for _ in $(seq 1 60); do
    if aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$1" --password "$PW" --permanent 2>/dev/null; then
      aws cognito-idp initiate-auth --client-id "$CLIENT" --auth-flow USER_PASSWORD_AUTH \
        --auth-parameters "USERNAME=$1,PASSWORD=$PW" --query AuthenticationResult.IdToken --output text
      return
    fi
    sleep 1
  done
  echo "tenant admin $1 was never provisioned" >&2; exit 1
}
TA=$(token "admin-a-$RUN@example.com"); TB=$(token "admin-b-$RUN@example.com")

API=$(aws apigateway get-rest-apis --query "items[0].id" --output text)
BASE="$FLOCI_URL/restapis/$API/local/_user_request_"
school() { # token, code, name, emis
  curl -s -X POST -H "Authorization: Bearer $1" -H 'content-type: application/json' "$BASE/schools" \
    -d "{\"schoolCode\":\"$2\",\"name\":\"$3\",\"emisSchoolCode\":\"$4\",\"schoolType\":\"k12\",\"gradeRange\":{\"start\":\"1\",\"end\":\"10\"}}" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["schoolId"])'
}
SA=$(school "$TA" SA01 "School A $RUN" "600${RUN: -5}1")
SB=$(school "$TB" SB01 "School B $MARK" "600${RUN: -5}2")

{
  for v in RUN MARK TENANT_A TENANT_B TA TB BASE SA SB; do printf 'export %s=%q\n' "$v" "${!v}"; done
  printf 'export CP_ID_TOKEN=%q\n' "$(cp_auth IdToken)"
} > "$FLOCI_STATE/tenants.env"
echo "==> tenants A and B onboarded ($FLOCI_STATE/tenants.env)"
