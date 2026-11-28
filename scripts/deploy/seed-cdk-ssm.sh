#!/usr/bin/env bash
#
# Copy CDK_PARAM_* / CDK_NAG_* / CDK_ADV_* keys from a gitignored
# server/.env.<profile> into SSM /edforge/<profile>/cdk/<KEY> (SecureString,
# Standard tier). Idempotent; prints key names only, never values. The
# CodeBuild deploy runner reads these at build time, and checks every key the
# code reads against the name list written to /edforge/<profile>/cdk/_MANIFEST.
#
#   scripts/deploy/seed-cdk-ssm.sh --profile <profile> --env-file server/.env.<profile> [--aws-profile <name>] [--region <r>]

set -euo pipefail

PROFILE=""
ENV_FILE=""
AWS_PROFILE_ARG=""
REGION=""

fail() { echo "FATAL: $*" >&2; exit 2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --aws-profile) AWS_PROFILE_ARG="${2:-}"; shift 2 ;;
    --region) REGION="${2:-}"; shift 2 ;;
    -h|--help) sed -n '3,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail "unknown argument: $1" ;;
  esac
done

[[ "$PROFILE" =~ ^[a-z][a-z0-9-]{1,31}$ ]] || fail "--profile is required and must be lowercase"
[[ -n "$ENV_FILE" && -f "$ENV_FILE" ]] || fail "--env-file is missing or unreadable"
command -v aws >/dev/null 2>&1 || fail "aws CLI not found"

AWS_ARGS=(--profile "${AWS_PROFILE_ARG:-$PROFILE}")
[[ -n "$REGION" ]] && AWS_ARGS+=(--region "$REGION")

SEEDED=0
SEEDED_KEYS=()
while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
  line="$(echo "$raw_line" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [[ -z "$line" || "$line" == \#* ]] && continue
  line="${line#export }"
  [[ "$line" != *=* ]] && continue
  key="${line%%=*}"
  val="${line#*=}"
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  [[ "$key" =~ ^(CDK_PARAM_|CDK_NAG_|CDK_ADV_)[A-Z0-9_]+$ ]] || continue
  [[ -z "$val" ]] && continue
  aws "${AWS_ARGS[@]}" ssm put-parameter \
    --name "/edforge/${PROFILE}/cdk/${key}" \
    --type SecureString \
    --value "$val" \
    --overwrite >/dev/null
  echo "    seeded: /edforge/${PROFILE}/cdk/${key}"
  SEEDED=$((SEEDED + 1))
  SEEDED_KEYS+=("$key")
done < "$ENV_FILE"

[[ "$SEEDED" -gt 0 ]] || fail "no CDK keys found in $ENV_FILE"
MANIFEST="$(printf '%s\n' "${SEEDED_KEYS[@]}" | sort -u | paste -sd, -)"
aws "${AWS_ARGS[@]}" ssm put-parameter \
  --name "/edforge/${PROFILE}/cdk/_MANIFEST" \
  --type String \
  --value "$MANIFEST" \
  --overwrite >/dev/null
echo "    manifest: /edforge/${PROFILE}/cdk/_MANIFEST ($SEEDED key names)"

echo "==> $SEEDED CDK parameter(s) seeded under /edforge/${PROFILE}/cdk/"
