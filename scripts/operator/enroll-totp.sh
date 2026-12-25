#!/usr/bin/env bash
# Sets up an authenticator app for one user of the operator (system-admin) pool.
# Needs AWS credentials for the account and the user's own password. It makes a
# temporary app client, and deletes it again when the script ends.
#
#   scripts/operator/enroll-totp.sh --region <region> [--username admin] [--pool-id <id>]
#
# New or lost phone: add --lost-phone.
set -euo pipefail

USERNAME=admin
REGION="${AWS_REGION:-}"
POOL=""
LOST=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --region) REGION="${2:-}"; shift 2 ;;
    --username) USERNAME="${2:-}"; shift 2 ;;
    --pool-id) POOL="${2:-}"; shift 2 ;;
    --lost-phone) LOST=yes; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$REGION" ]] || { echo "--region is required" >&2; exit 2; }
idp() { aws --region "$REGION" cognito-idp "$@"; }

if [[ -z "$POOL" ]]; then
  POOL=$(aws --region "$REGION" cloudformation list-stack-resources --stack-name controlplane-stack \
    --query "StackResourceSummaries[?ResourceType=='AWS::Cognito::UserPool'].PhysicalResourceId" --output text | xargs)
fi
[[ -n "$POOL" && "$POOL" != *[[:space:]]* ]] || { echo "could not find one operator pool; pass --pool-id" >&2; exit 1; }

read -r ENABLED MODE < <(idp get-user-pool-mfa-config --user-pool-id "$POOL" \
  --query '[SoftwareTokenMfaConfiguration.Enabled, MfaConfiguration]' --output text)
[[ "$ENABLED" == "True" ]] || { echo "authenticator apps are not switched on for this pool yet: deploy controlplane-stack first" >&2; exit 1; }

set_mode() {
  idp set-user-pool-mfa-config --user-pool-id "$POOL" --software-token-mfa-configuration Enabled=true --mfa-configuration "$1" >/dev/null
}

CLIENT=""
REQUEST=""
RESTORE=""
cleanup() {
  [[ -z "$REQUEST" ]] || rm -f "$REQUEST"
  if [[ -n "$RESTORE" ]]; then
    set_mode ON && echo "sign-in is back to requiring a code" || echo "COULD NOT restore the required mode: run the script again with --lost-phone" >&2
  fi
  [[ -z "$CLIENT" ]] || { idp delete-user-pool-client --user-pool-id "$POOL" --client-id "$CLIENT" && echo "temporary app client deleted"; }
}
trap cleanup EXIT

CLIENT=$(idp create-user-pool-client --user-pool-id "$POOL" --client-name operator-enroll-temp --no-generate-secret \
  --explicit-auth-flows ALLOW_ADMIN_USER_PASSWORD_AUTH ALLOW_REFRESH_TOKEN_AUTH --query UserPoolClient.ClientId --output text)

read -rsp "Password for $USERNAME: " PASSWORD; echo
REQUEST=$(mktemp)
PASSWORD="$PASSWORD" python3 -c 'import json,os,sys; print(json.dumps({"UserPoolId":sys.argv[1],"ClientId":sys.argv[2],"AuthFlow":"ADMIN_USER_PASSWORD_AUTH","AuthParameters":{"USERNAME":sys.argv[3],"PASSWORD":os.environ["PASSWORD"]}}))' \
  "$POOL" "$CLIENT" "$USERNAME" >"$REQUEST"
unset PASSWORD

sign_in() {
  local out
  out=$(idp admin-initiate-auth --cli-input-json "file://$REQUEST" \
    --query "[ChallengeName || 'NONE', AuthenticationResult.AccessToken || 'NONE']" --output text) ||
    { echo "sign-in failed: check the username and password. Nothing was changed." >&2; exit 1; }
  read -r CHALLENGE TOKEN <<<"$out"
}
sign_in

if [[ "$CHALLENGE" == SOFTWARE_TOKEN_MFA ]]; then
  [[ -n "$LOST" ]] || { echo "$USERNAME already has an authenticator app set up. For a new phone add --lost-phone."; exit 0; }
  if [[ "$MODE" == ON ]]; then RESTORE=yes; set_mode OPTIONAL; fi
  idp admin-set-user-mfa-preference --user-pool-id "$POOL" --username "$USERNAME" \
    --software-token-mfa-settings Enabled=false,PreferredMfa=false
  sign_in
fi
# A required pool asks a user with no app to set one up instead of signing them in.
if [[ "$CHALLENGE" == MFA_SETUP && "$MODE" == ON ]]; then
  RESTORE=yes
  set_mode OPTIONAL
  sign_in
fi
case "$CHALLENGE" in
  NONE) ;;
  NEW_PASSWORD_REQUIRED) echo "Sign in to the admin site once and set a new password, then run this again." >&2; exit 1 ;;
  *) echo "unexpected sign-in step: $CHALLENGE. Run again with --lost-phone." >&2; exit 1 ;;
esac

SECRET=$(idp associate-software-token --access-token "$TOKEN" --query SecretCode --output text)
echo
echo "In the authenticator app choose \"enter a setup key\", account $USERNAME, and type this key:"
echo "  $SECRET"
echo "Keep the key private. Clear this window when you are done."
STATUS=""
for _ in 1 2 3; do
  read -rp "6-digit code the app now shows: " CODE
  STATUS=$(idp verify-software-token --access-token "$TOKEN" --user-code "$CODE" --friendly-device-name operator --query Status --output text 2>/dev/null) || STATUS=""
  [[ "$STATUS" == "SUCCESS" ]] && break
  echo "That code was not accepted. Wait for the next one and type it (check the phone's clock is automatic)."
done
[[ "$STATUS" == "SUCCESS" ]] || { echo "no code was accepted; run the script again" >&2; exit 1; }
idp set-user-mfa-preference --access-token "$TOKEN" --software-token-mfa-settings Enabled=true,PreferredMfa=true
idp admin-get-user --user-pool-id "$POOL" --username "$USERNAME" --query UserMFASettingList --output text | grep -q SOFTWARE_TOKEN_MFA ||
  { echo "set up did not stick; run the script again" >&2; exit 1; }
echo "Done. The next sign-in to the admin site asks $USERNAME for a code."
