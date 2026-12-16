#!/usr/bin/env bash
# Cross-tenant smoke against Floci (after scripts/floci/up.sh).
# Onboards two tenants through the real control-plane path (registration API,
# EventBridge, provisioner, seeder), signs in each tenant admin, and checks
# that neither can read, list or change the other's school. Exits 1 on a leak.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
PW='Floci-Local-1!'
fail=0
check() { # label, expected, actual
  if [[ "$2" == "$3" ]]; then echo "ok    $1 ($3)"; else echo "FAIL  $1: expected $2, got $3"; fail=1; fi
}

CP_API=$(aws apigatewayv2 get-apis --query "Items[?Name=='controlPlaneAPI'].ApiId" --output text)
CP_POOL=$(aws cognito-idp list-user-pools --max-results 20 --query "UserPools[?starts_with(Name,'controlplane')].Id" --output text)
CP_CLIENT=$(aws cognito-idp list-user-pool-clients --user-pool-id "$CP_POOL" --query "UserPoolClients[?contains(ClientName,'UserClient')].ClientId" --output text)
aws cognito-idp admin-set-user-password --user-pool-id "$CP_POOL" --username admin --password "$PW" --permanent
ADMIN=$(aws cognito-idp initiate-auth --client-id "$CP_CLIENT" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=admin,PASSWORD=$PW" --query AuthenticationResult.AccessToken --output text)
cp_api() { curl -s -H "Host: $CP_API.execute-api.localhost.floci.io" -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' "$FLOCI_URL$1" "${@:2}"; }

RUN=$(date +%s)
for n in a b; do
  id=$(python3 -c 'import uuid; print(uuid.uuid4())')
  cp_api /tenant-registrations -X POST -d "{\"tenantId\":\"$id\",\"tenantData\":{\"tenantName\":\"Floci $n $RUN\",\"email\":\"admin-$n-$RUN@example.com\",\"tier\":\"BASIC\",\"country\":\"NPL\",\"archetype\":\"PABSON\",\"tenantTag\":\"internal-dev\",\"prices\":[],\"useFederation\":\"false\",\"useEc2\":\"false\",\"useRProxy\":\"true\"},\"tenantRegistrationData\":{\"registrationStatus\":\"In progress\"}}" >/dev/null
done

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
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
school() { # token, code, emis
  curl -s -X POST -H "Authorization: Bearer $1" -H 'content-type: application/json' "$BASE/schools" \
    -d "{\"schoolCode\":\"$2\",\"name\":\"School $2\",\"emisSchoolCode\":\"$3\",\"schoolType\":\"k12\",\"gradeRange\":{\"start\":\"1\",\"end\":\"10\"}}" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["schoolId"])'
}
SA=$(school "$TA" SA01 600${RUN: -5}1); SB=$(school "$TB" SB01 600${RUN: -5}2)
codes() { curl -s -H "Authorization: Bearer $1" "$BASE/schools" | python3 -c 'import json,sys; print(",".join(sorted(i["schoolCode"] for i in json.load(sys.stdin)["items"])))'; }

check "A reads own school"         200 "$(status -H "Authorization: Bearer $TA" "$BASE/schools/$SA")"
check "A reads B's school"         404 "$(status -H "Authorization: Bearer $TA" "$BASE/schools/$SB")"
check "B reads A's school"         404 "$(status -H "Authorization: Bearer $TB" "$BASE/schools/$SA")"
check "A renames B's school"       404 "$(status -X PATCH -H "Authorization: Bearer $TA" -H 'content-type: application/json' "$BASE/schools/$SB" -d '{"name":"changed by A"}')"
check "A's school list"            SA01 "$(codes "$TA")"
check "B's school list"            SB01 "$(codes "$TB")"
check "no token"                   401 "$(status "$BASE/schools")"
CP_ID=$(aws cognito-idp initiate-auth --client-id "$CP_CLIENT" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=admin,PASSWORD=$PW" --query AuthenticationResult.IdToken --output text)
check "token from another pool"    401 "$(status -H "Authorization: Bearer $CP_ID" "$BASE/schools")"
floci_fidelity_note
exit $fail
