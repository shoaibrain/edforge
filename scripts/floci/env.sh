# Sourced by the Floci scripts. Pins every AWS client to the emulator's fake
# account so no command here can reach a real AWS account.
unset AWS_PROFILE AWS_SESSION_TOKEN AWS_CA_BUNDLE AWS_DEFAULT_PROFILE
export AWS_ACCESS_KEY_ID=000000000000 AWS_SECRET_ACCESS_KEY=floci
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
export FLOCI_URL="${FLOCI_URL:-http://localhost:4566}"
export AWS_ENDPOINT_URL="$FLOCI_URL"
# Older AWS CLIs ignore AWS_ENDPOINT_URL, so the endpoint is also passed explicitly.
aws() { command aws --endpoint-url "$FLOCI_URL" "$@"; }
export -f aws
export CDK_DISABLE_CLI_TELEMETRY=true CDK_NAG_ENABLED=false EDFORGE_ENV=floci
export CDK_DEFAULT_ACCOUNT=000000000000 CDK_DEFAULT_REGION=us-east-1
export CDK_PARAM_SYSTEM_ADMIN_EMAIL=admin@example.com
export CDK_PARAM_CORS_ALLOWED_ORIGINS=http://localhost:3000 CDK_PARAM_CLIENT_APP_URL=http://localhost:3000
export CDK_PARAM_STAGE=local CDK_PARAM_TENANT_ID=basic CDK_PARAM_TENANT_NAME=basic CDK_PARAM_TIER=basic
export CDK_PARAM_USE_FEDERATION=true CDK_PARAM_COMMIT_ID=floci CDK_PARAM_ANALYTICS_ENABLED=false
export CDK_PARAM_AUTH_CLAIM_CHECK="${CDK_PARAM_AUTH_CLAIM_CHECK:-enforce}"
export CDK_PARAM_AUTHORIZER_ISSUER_CHECK="${CDK_PARAM_AUTHORIZER_ISSUER_CHECK:-enforce}"
# Issuer Floci puts in Cognito tokens (its base URL plus the pool id).
export FLOCI_ISSUER_BASE=https://floci:4566
export FLOCI_STATE="${FLOCI_STATE:-/tmp/floci-state}"

floci_fidelity_note() {
  cat <<'NOTE'
--- EMULATOR-ONLY RESULTS (Floci), see scripts/floci/FIDELITY.md ---
Patched for Floci, so not proven here: Cognito issuer URL, REST stage variables,
  Powertools layer, Lambda architecture, control-plane JWT issuer.
Not covered here: CloudFormation updates of existing stacks and export checks,
  IAM condition keys (ABAC LeadingKeys) and resource policies, analytics-stack,
  CloudFront, SES, CodePipeline, SBT registration status callback.
Still required after a real deploy: cdk diff, /deploy inspect dlq|tables|alarms|errors,
  post-deploy-readonly and post-deploy-roles, rbac-smoke-test on the internal test tenant.
NOTE
}
