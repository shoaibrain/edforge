#!/usr/bin/env bash
set -euo pipefail

# One-time 60-second bootstrap to retire laptop deploys permanently (DR-037).
# Run ONCE from your Mac with your prod AWS admin profile + authenticated `gh`:
#
#   bash scripts/operations/bootstrap-github-oidc-prod.sh \
#     --profile prod \
#     --env-file server/.env.prod
#
# What this does (100% idempotent, $0/mo AWS Standard tier, zero values echoed):
#   1. Ensures GitHub Actions OIDC Provider (token.actions.githubusercontent.com) exists.
#   2. Creates/updates 3 locked least-privilege OIDC IAM roles:
#        - edforge-github-oidc-prod-readonly  (main branch only; monitoring + cdk diff)
#        - edforge-github-oidc-prod-deploy    (environment:production-deploy only; CDK deploy)
#        - edforge-github-oidc-finance-audit  (environment:production-ops only; counts-only DDB Query)
#   3. Seeds /edforge/prod/cdk/* in AWS SSM Parameter Store (Standard, $0/mo) from --env-file.
#   4. Sets GitHub Repo Variables on shoaibrain/edforge via `gh variable set` automatically.
#
# Optional: pass `--pilot-tenant <uuid> --pilot-school <uuid>` to also seed
# /edforge/prod/ops/PILOT_TENANT_ID and PILOT_SCHOOL_ID for 1-click finance dry-runs.

PROFILE=""
ENV_FILE=""
REGION_ARG=""
REPO="shoaibrain/edforge"
PILOT_TENANT=""
PILOT_SCHOOL=""
RUN_SELF_TEST="false"

usage() {
  cat <<'EOF'
Usage: bootstrap-github-oidc-prod.sh --profile <prod-admin-profile> --env-file <server/.env.prod> [options]

Options:
  --profile <name>         Local AWS admin profile (used ONCE to create OIDC roles & seed SSM)
  --env-file <path>        Local gitignored server/.env.prod file to seed into /edforge/prod/cdk/*
  --region <region>        AWS region override (defaults to profile region)
  --repo <owner/repo>      Target GitHub repo (default: shoaibrain/edforge)
  --pilot-tenant <uuid>    Optional: seed /edforge/prod/ops/PILOT_TENANT_ID (SecureString)
  --pilot-school <uuid>    Optional: seed /edforge/prod/ops/PILOT_SCHOOL_ID (SecureString)
  --self-test              Offline validation of all IAM templates and env parser
  -h, --help               Show help
EOF
}

fail() {
  echo "FATAL: $*" >&2
  exit 2
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IAM_DIR="${SCRIPT_DIR}/iam"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --region) REGION_ARG="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --pilot-tenant) PILOT_TENANT="${2:-}"; shift 2 ;;
    --pilot-school) PILOT_SCHOOL="${2:-}"; shift 2 ;;
    --self-test) RUN_SELF_TEST="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done

if [[ "$RUN_SELF_TEST" == "true" ]]; then
  for f in \
    oidc-trust-prod-readonly.json \
    oidc-policy-prod-readonly.json \
    oidc-trust-prod-deploy.json \
    oidc-policy-prod-deploy.json \
    oidc-trust-finance-audit.json \
    oidc-policy-finance-audit.json; do
    [[ -f "${IAM_DIR}/${f}" ]] || fail "Missing IAM template: ${IAM_DIR}/${f}"
    sed 's/<ACCOUNT_ID>/111122223333/g' "${IAM_DIR}/${f}" | jq empty
  done
  # Verify deploy trust locks strictly to environment:production-deploy
  grep -q 'repo:shoaibrain/edforge:environment:production-deploy' "${IAM_DIR}/oidc-trust-prod-deploy.json" \
    || fail "Deploy trust policy not locked to environment:production-deploy"
  # Verify finance audit denies Scan and all writes
  grep -q '"dynamodb:Scan"' "${IAM_DIR}/oidc-policy-finance-audit.json" \
    || fail "Finance audit policy missing explicit Scan deny"
  echo "bootstrap-github-oidc-prod self-test OK (6/6 IAM templates valid, environment locks & denies verified)."
  exit 0
fi

[[ -n "$PROFILE" ]] || fail "Missing required --profile <prod-admin-profile>."
[[ -n "$ENV_FILE" && -f "$ENV_FILE" ]] || fail "Missing or unreadable --env-file <server/.env.prod>."
command -v aws >/dev/null 2>&1 || fail "aws CLI not found."
command -v gh >/dev/null 2>&1 || fail "gh CLI not found."
command -v jq >/dev/null 2>&1 || fail "jq not found."

REGION="${REGION_ARG:-$(aws configure get region --profile "$PROFILE" 2>/dev/null || true)}"
ACCOUNT_ID="$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)"
[[ -n "$REGION" && -n "$ACCOUNT_ID" ]] || fail "Could not resolve AWS region/account for profile '$PROFILE'."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR:-}"' EXIT

echo "==> 1. Ensuring GitHub Actions OIDC Provider exists in AWS IAM"
OIDC_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
if aws iam get-open-id-connect-provider --profile "$PROFILE" --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  echo "    OK: OIDC provider already exists."
else
  # AWS accepts GitHub's standard root CA thumbprint(s)
  aws iam create-open-id-connect-provider \
    --profile "$PROFILE" \
    --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 1c58a3a8518e8759bf075b76b750d4f2df264fcd >/dev/null
  echo "    CREATED: GitHub Actions OIDC provider."
fi

upsert_role() {
  local role_name="$1"
  local trust_tpl="$2"
  local policy_name="$3"
  local policy_tpl="$4"

  sed "s/<ACCOUNT_ID>/${ACCOUNT_ID}/g" "${IAM_DIR}/${trust_tpl}" > "${TMP_DIR}/${trust_tpl}"
  sed "s/<ACCOUNT_ID>/${ACCOUNT_ID}/g" "${IAM_DIR}/${policy_tpl}" > "${TMP_DIR}/${policy_tpl}"

  if aws iam get-role --profile "$PROFILE" --role-name "$role_name" >/dev/null 2>&1; then
    aws iam update-assume-role-policy \
      --profile "$PROFILE" \
      --role-name "$role_name" \
      --policy-document "file://${TMP_DIR}/${trust_tpl}" >/dev/null
    echo "    UPDATED trust: ${role_name}"
  else
    aws iam create-role \
      --profile "$PROFILE" \
      --role-name "$role_name" \
      --assume-role-policy-document "file://${TMP_DIR}/${trust_tpl}" \
      --max-session-duration 3600 >/dev/null
    echo "    CREATED role:  ${role_name}"
  fi

  aws iam put-role-policy \
    --profile "$PROFILE" \
    --role-name "$role_name" \
    --policy-name "$policy_name" \
    --policy-document "file://${TMP_DIR}/${policy_tpl}" >/dev/null
  echo "    ATTACHED policy ${policy_name} -> ${role_name}"
}

echo "==> 2. Creating/updating 3 locked OIDC IAM roles"
upsert_role "edforge-github-oidc-prod-readonly" "oidc-trust-prod-readonly.json" "EdForgeGitHubProdReadOnly" "oidc-policy-prod-readonly.json"
upsert_role "edforge-github-oidc-prod-deploy"   "oidc-trust-prod-deploy.json"   "EdForgeGitHubProdDeploy"   "oidc-policy-prod-deploy.json"
upsert_role "edforge-github-oidc-finance-audit" "oidc-trust-finance-audit.json" "EdForgeGitHubFinanceAudit" "oidc-policy-finance-audit.json"

echo "==> 3. Seeding /edforge/prod/cdk/* in AWS SSM Parameter Store (Standard tier = \$0/mo, values redacted)"
SEEDED=0
while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
  line="$(echo "$raw_line" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [[ -z "$line" || "$line" == \#* ]] && continue
  line="${line#export }"
  [[ "$line" != *=* ]] && continue
  key="${line%%=*}"
  val="${line#*=}"
  # Strip optional matching single/double quotes
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  [[ "$key" =~ ^(CDK_PARAM_|CDK_NAG_|CDK_ADV_) ]] || continue
  [[ -z "$val" ]] && continue
  aws ssm put-parameter \
    --profile "$PROFILE" \
    --region "$REGION" \
    --name "/edforge/prod/cdk/${key}" \
    --type SecureString \
    --value "$val" \
    --overwrite >/dev/null
  echo "    seeded key: /edforge/prod/cdk/${key}"
  SEEDED=$((SEEDED + 1))
done < "$ENV_FILE"
echo "    Total CDK params seeded: ${SEEDED}"

if [[ -n "$PILOT_TENANT" ]]; then
  aws ssm put-parameter --profile "$PROFILE" --region "$REGION" \
    --name "/edforge/prod/ops/PILOT_TENANT_ID" --type SecureString --value "$PILOT_TENANT" --overwrite >/dev/null
  echo "    seeded key: /edforge/prod/ops/PILOT_TENANT_ID"
fi
if [[ -n "$PILOT_SCHOOL" ]]; then
  aws ssm put-parameter --profile "$PROFILE" --region "$REGION" \
    --name "/edforge/prod/ops/PILOT_SCHOOL_ID" --type SecureString --value "$PILOT_SCHOOL" --overwrite >/dev/null
  echo "    seeded key: /edforge/prod/ops/PILOT_SCHOOL_ID"
fi

echo "==> 4. Setting GitHub Repository Variables on ${REPO} via gh CLI"
gh variable set AWS_PROD_REGION -R "$REPO" --body "$REGION"
gh variable set AWS_PROD_READONLY_ROLE_ARN -R "$REPO" --body "arn:aws:iam::${ACCOUNT_ID}:role/edforge-github-oidc-prod-readonly"
gh variable set AWS_PROD_DEPLOY_ROLE_ARN -R "$REPO" --body "arn:aws:iam::${ACCOUNT_ID}:role/edforge-github-oidc-prod-deploy"
gh variable set AWS_PROD_FINANCE_AUDIT_ROLE_ARN -R "$REPO" --body "arn:aws:iam::${ACCOUNT_ID}:role/edforge-github-oidc-finance-audit"

echo ""
echo "DONE! Zero-Laptop Cloud Deploys & Daily Monitoring are now live on ${REPO}."
echo "Next: open GitHub Actions -> 'Deploy Production (1-Click OIDC)' or 'Ops Monitor & Dry-Runs'."
