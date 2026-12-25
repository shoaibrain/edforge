#!/usr/bin/env bash
# Sets up an authenticator app for one user of the operator (system-admin) pool.
# Needs AWS credentials for the account and the user's own password. It makes a
# temporary app client, and deletes it again when the script ends.
#
#   scripts/operator/enroll-totp.sh --region <region> [--username admin] [--pool-id <id>]
set -euo pipefail

USERNAME=admin
REGION="${AWS_REGION:-}"
POOL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    --username) USERNAME="$2"; shift 2 ;;
    --pool-id) POOL="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$REGION" ]] || { echo "--region is required" >&2; exit 2; }
idp() { aws --region "$REGION" cognito-idp "$@"; }

if [[ -z "$POOL" ]]; then
  POOL=$(aws --region "$REGION" cloudformation describe-stack-resources --stack-name controlplane-stack \
    --query "StackResources[?ResourceType=='AWS::Cognito::UserPool'].PhysicalResourceId" --output text)
fi
[[ -n "$POOL" && "$POOL" != *[[:space:]]* ]] || { echo "could not find one operator pool; pass --pool-id" >&2; exit 1; }

MODE=$(idp get-user-pool-mfa-config --user-pool-id "$POOL" --query SoftwareTokenMfaConfiguration.Enabled --output text)
[[ "$MODE" == "True" ]] || { echo "authenticator apps are not switched on for this pool yet: deploy controlplane-stack first" >&2; exit 1; }

CLIENT=$(idp create-user-pool-client --user-pool-id "$POOL" --client-name operator-enroll-temp --no-generate-secret \
  --explicit-auth-flows ALLOW_ADMIN_USER_PASSWORD_AUTH ALLOW_REFRESH_TOKEN_AUTH --query UserPoolClient.ClientId --output text)
trap 'idp delete-user-pool-client --user-pool-id "$POOL" --client-id "$CLIENT" && echo "temporary app client deleted"' EXIT

read -rsp "Password for $USERNAME: " PASSWORD; echo
read -r CHALLENGE TOKEN < <(
  PASSWORD="$PASSWORD" python3 -c 'import json,os,sys; print(json.dumps({"UserPoolId":sys.argv[1],"ClientId":sys.argv[2],"AuthFlow":"ADMIN_USER_PASSWORD_AUTH","AuthParameters":{"USERNAME":sys.argv[3],"PASSWORD":os.environ["PASSWORD"]}}))' \
    "$POOL" "$CLIENT" "$USERNAME" |
  idp admin-initiate-auth --cli-input-json file:///dev/stdin \
    --query "[ChallengeName || 'NONE', AuthenticationResult.AccessToken || 'NONE']" --output text
)
unset PASSWORD
case "$CHALLENGE" in
  NONE) ;;
  SOFTWARE_TOKEN_MFA) echo "$USERNAME already has an authenticator app set up. Nothing to do."; exit 0 ;;
  NEW_PASSWORD_REQUIRED) echo "Sign in to the admin site once and set a new password, then run this again." >&2; exit 1 ;;
  *) echo "unexpected sign-in step: ${CHALLENGE:-none returned}" >&2; exit 1 ;;
esac

SECRET=$(idp associate-software-token --access-token "$TOKEN" --query SecretCode --output text)
echo
echo "In the authenticator app choose \"enter a setup key\", account $USERNAME, and type this key:"
echo "  $SECRET"
echo "Keep the key private. Clear this window when you are done."
read -rp "6-digit code the app now shows: " CODE
STATUS=$(idp verify-software-token --access-token "$TOKEN" --user-code "$CODE" --friendly-device-name operator --query Status --output text)
[[ "$STATUS" == "SUCCESS" ]] || { echo "the code was not accepted; run the script again" >&2; exit 1; }
idp set-user-mfa-preference --access-token "$TOKEN" --software-token-mfa-settings Enabled=true,PreferredMfa=true
idp admin-get-user --user-pool-id "$POOL" --username "$USERNAME" --query UserMFASettingList --output text | grep -q SOFTWARE_TOKEN_MFA ||
  { echo "set up did not stick; run the script again" >&2; exit 1; }
echo "Done. The next sign-in to the admin site asks $USERNAME for a code."
