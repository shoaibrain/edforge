#!/usr/bin/env bash
#
# Offline test of the CodeBuild deploy runner's gates. Runs the real
# codebuild-run.sh, diff-gates.py and load-prod-cdk-ssm.py in a throwaway tree
# with stand-ins for aws, scripts/deploy.sh and the health check. No AWS calls.
#
#   bash scripts/deploy/test-runner-gates.sh

set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
PASS=0
FAIL=0

T="$WORK/tree"
mkdir -p "$T/scripts/deploy" "$T/scripts/operations" "$T/server/bin" "$T/server/cdk.out" "$WORK/bin" "$WORK/fx"
cp "$SRC"/scripts/deploy/codebuild-run.sh "$SRC"/scripts/deploy/diff-gates.py "$SRC"/scripts/deploy/redact-stream.pl \
  "$SRC"/scripts/deploy/post-receipt.py "$T/scripts/deploy/"
cp "$SRC/scripts/operations/load-prod-cdk-ssm.py" "$T/scripts/operations/"
cat > "$T/server/bin/app.ts" <<'EOF'
process.env.CDK_PARAM_SYSTEM_ADMIN_EMAIL; process.env.CDK_PARAM_CORS_ALLOWED_ORIGINS;
process.env.CDK_PARAM_STAGE; process.env.CDK_PARAM_SBT_SCRIPT_JOBS;
EOF

# Stand-in for scripts/deploy.sh: writes the fixture diff log + template.
cat > "$T/scripts/deploy.sh" <<'EOF'
#!/usr/bin/env bash
stack="$1"; profile="$2"; shift 2
echo "$stack $*" >> "$FX/deploy-calls"
if [[ " $* " == *" --diff-only "* ]]; then
  cp "$FX/$stack.diff" "$EDFORGE_DEPLOY_LOG_DIR/diff-$profile-$stack-$(date +%s%N).log"
  cp "$FX/$stack.new.json" "$(dirname "$0")/../server/cdk.out/$stack.template.json"
fi
# FAIL_STACK=<stack> makes that stack's deploy (not its diff) fail.
[[ "$stack" == "${FAIL_STACK:-}" && " $* " != *" --diff-only "* ]] && exit 7
exit 0
EOF
# Stand-in for the read-only health check.
cat > "$T/scripts/operations/aws-monitor-check.sh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$FX/health-calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FX/health-calls"
if [[ "$n" == "${FAKE_ALARM_ON_CALL:-0}" ]]; then echo "    - SomeAlarm: state=ALARM"; else echo "    - SomeAlarm: state=OK"; fi
EOF
# Stand-in for the read-only post-deploy smoke: FAKE_SMOKE=fail makes one check fail.
cat > "$T/scripts/deploy/post-deploy-smoke.py" <<'EOF'
#!/usr/bin/env python3
import json, os, sys
out = sys.argv[sys.argv.index("--out") + 1]
ok = os.environ.get("FAKE_SMOKE", "pass") == "pass"
with open(os.environ["FX"] + "/smoke-calls", "a") as fh:
    fh.write("smoke\n")
print("    smoke: %s" % ("5/5 passed" if ok else "4/5 passed"))
json.dump({"passed": 5 if ok else 4, "total": 5, "ok": ok, "problem": "",
           "failures": [] if ok else ["finance: agreements (500)"]}, open(out, "w"))
sys.exit(0 if ok else 1)
EOF
chmod +x "$T/scripts/deploy.sh" "$T/scripts/operations/aws-monitor-check.sh"

# Stand-in for the aws CLI.
cat > "$WORK/bin/aws" <<'EOF'
#!/usr/bin/env bash
a=" $* "
arg() { echo "$a" | sed -E "s/.* $1 ([^ ]+).*/\1/"; }
case "$1 $2" in
  "ssm get-parameters")
    python3 - "$FX/ssm.json" "$@" <<'PY'
import json, sys
store = json.load(open(sys.argv[1]))
names = sys.argv[sys.argv.index("--names") + 1:]
names = names[: next((i for i, n in enumerate(names) if n.startswith("--")), len(names))]
print(json.dumps({"Parameters": [{"Name": n, "Value": store[n]} for n in names if n in store]}))
PY
    ;;
  "ssm get-parameter")
    [[ -n "${FAKE_MANIFEST:-}" ]] || { echo "ParameterNotFound" >&2; exit 254; }
    echo "$FAKE_MANIFEST" ;;
  "cloudformation describe-stacks")
    s="$(arg --stack-name)"
    [[ -f "$FX/$s.describe.json" ]] || { echo "Stack with id $s does not exist" >&2; exit 254; }
    cat "$FX/$s.describe.json" ;;
  "cloudformation get-template")
    s="$(arg --stack-name)"
    python3 -c 'import json,sys; print(json.dumps({"TemplateBody": json.load(open(sys.argv[1]))}))' "$FX/$s.deployed.json" ;;
  "cloudformation list-imports")
    e="$(arg --export-name)"
    if [[ -f "$FX/imports-$e" ]]; then echo "{\"Imports\": [\"$(cat "$FX/imports-$e")\"]}";
    else echo "Export '$e' is not imported by any stack." >&2; exit 254; fi ;;
  "codebuild batch-get-builds")
    cat <<J
{"builds":[{"projectName":"edforge-deploy-runner","buildStatus":"SUCCEEDED","resolvedSourceVersion":"$CODEBUILD_RESOLVED_SOURCE_VERSION","environment":{"environmentVariables":[{"name":"MODE","value":"diff"},{"name":"PROFILE","value":"prod"},{"name":"STACKS","value":"all-basic-ordered"},{"name":"ALLOW_IAM_CHANGES","value":"${FAKE_DIFF_IAM:-false}"}]}}]}
J
    ;;
  *) echo "unexpected aws call: $*" >&2; exit 254 ;;
esac
EOF
chmod +x "$WORK/bin/aws"

FX="$WORK/fx"
export FX
API_OUT='{"Outputs":{"ApiUrl":{"Value":{"Ref":"Api"},"Export":{"Name":"E-Api"}}}}'

reset_fixtures() {
  rm -f "$FX"/* "$T"/server/cdk.out/*
  cat > "$FX/ssm.json" <<'EOF'
{"/edforge/prod/cdk/CDK_PARAM_SYSTEM_ADMIN_EMAIL": "ops-mailbox",
 "/edforge/prod/cdk/CDK_PARAM_CORS_ALLOWED_ORIGINS": "https://app.example",
 "/edforge/prod/cdk/CDK_PARAM_STAGE": "prod"}
EOF
  for s in shared-infra-stack tenant-template-stack-basic; do
    printf 'Resources\n[~] AWS::Lambda::Function Fn Fn1 \n' > "$FX/$s.diff"
    echo '{"Outputs":{}}' > "$FX/$s.new.json"
  done
  echo "$API_OUT" > "$FX/shared-infra-stack.new.json"
  echo "$API_OUT" > "$FX/shared-infra-stack.deployed.json"
  echo '{"Stacks":[{"Outputs":[{"OutputKey":"ApiUrl","ExportName":"E-Api"}]}]}' > "$FX/shared-infra-stack.describe.json"
}

# run_case <name> <expected rc: 0|nonzero> <expected output regex> [ENV=value ...]
run_case() {
  local name="$1" want="$2" pattern="$3" rc=0 out state
  shift 3
  state="$(mktemp -d "$WORK/state.XXXX")"
  out="$(env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=diff STACKS=all-basic-ordered \
    RUNNER_PROJECT_NAME=edforge-deploy-runner FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
    CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$state" "$@" \
    bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' run; rc=\$?; bash '$T/scripts/deploy/codebuild-run.sh' summary >/dev/null 2>&1; exit \$rc" 2>&1)" || rc=$?
  if { [[ "$want" == 0 && "$rc" -eq 0 ]] || [[ "$want" != 0 && "$rc" -ne 0 ]]; } && grep -qE "$pattern" <<< "$out"; then
    echo "  PASS: $name"; PASS=$((PASS + 1))
  else
    echo "  FAIL: $name (rc=$rc, wanted $want, pattern '$pattern')"; FAIL=$((FAIL + 1))
    printf '%s\n' "$out" | sed 's/^/      | /' | tail -n 15
  fi
}

echo "==> runner gate tests"

reset_fixtures
run_case "clean diff passes all gates" 0 "gate exports: OK"

reset_fixtures
printf 'Resources\n[~] AWS::DynamoDB::Table Identity IdentityT1 replace\n' > "$FX/tenant-template-stack-basic.diff"
run_case "table replacement fails even with the flag" nonzero "destroyed or replaced" ALLOW_DDB_CHANGES=true

reset_fixtures
printf 'Resources\n[~] AWS::DynamoDB::Table Identity IdentityT1 \n' > "$FX/tenant-template-stack-basic.diff"
run_case "table modify fails without the flag" nonzero "ALLOW_DDB_CHANGES=true"
reset_fixtures
printf 'Resources\n[~] AWS::DynamoDB::Table Identity IdentityT1 \n' > "$FX/tenant-template-stack-basic.diff"
run_case "table modify passes with the flag" 0 "gate changes: OK" ALLOW_DDB_CHANGES=true

reset_fixtures
printf 'IAM Statement Changes\nResources\n[+] AWS::Lambda::Permission P P1\n' > "$FX/shared-infra-stack.diff"
run_case "IAM change fails without the flag" nonzero "ALLOW_IAM_CHANGES=true"
reset_fixtures
printf 'IAM Statement Changes\nResources\n[+] AWS::Lambda::Permission P P1\n' > "$FX/shared-infra-stack.diff"
run_case "IAM change passes with the flag" 0 "allow:   iam=true" ALLOW_IAM_CHANGES=true

reset_fixtures
echo '{"Outputs":{"ApiUrl":{"Value":{"Ref":"Api2"},"Export":{"Name":"E-Api"}}}}' > "$FX/shared-infra-stack.new.json"
echo "tenant-template-stack-basic" > "$FX/imports-E-Api"
run_case "changed export with an importer fails" nonzero "imported by: tenant-template-stack-basic"
reset_fixtures
echo '{"Outputs":{"ApiUrl":{"Value":{"Ref":"Api2"},"Export":{"Name":"E-Api"}}}}' > "$FX/shared-infra-stack.new.json"
run_case "changed export with no importer passes" 0 "no importers, safe"
reset_fixtures
printf 'Resources\n[~] AWS::ApiGateway::RestApi Api Api replace\n' > "$FX/shared-infra-stack.diff"
echo "tenant-template-stack-basic" > "$FX/imports-E-Api"
run_case "export of a replaced resource with an importer fails" nonzero "references a resource the diff replaces"

reset_fixtures
run_case "diff steps carry --exclusively" 0 "gate exports: OK"
if grep -q "^shared-infra-stack --diff-only --exclusively" "$FX/deploy-calls" \
  && grep -q "^tenant-template-stack-basic --diff-only --prebuilt-bundles --exclusively" "$FX/deploy-calls"; then
  echo "  PASS: diff steps carry --exclusively"; PASS=$((PASS + 1))
else
  echo "  FAIL: diff steps carry --exclusively"; FAIL=$((FAIL + 1))
fi

reset_fixtures
printf 'Resources\n[~] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B may be replaced\n' > "$FX/tenant-template-stack-basic.diff"
run_case "allowlisted custom resource re-stamp passes and is noted" 0 "note: custom resource change"
reset_fixtures
printf 'Resources\n[~] Custom::AWS Seed/Resource SeedABC123 may be replaced\n' > "$FX/tenant-template-stack-basic.diff"
run_case "custom resource replacement not on the allowlist fails" nonzero "not allowlisted" ALLOW_IAM_CHANGES=true ALLOW_DDB_CHANGES=true
reset_fixtures
printf 'Resources\n[-] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B destroy\n' > "$FX/tenant-template-stack-basic.diff"
run_case "custom resource destroy fails even when allowlisted" nonzero "runs its delete handler"

reset_fixtures
printf 'Resources\n[~] AWS::Cognito::UserPoolClient Client Client1 replace\n' > "$FX/shared-infra-stack.diff"
run_case "user pool client replacement fails even with both flags" nonzero "stateful resource would be destroyed or replaced" \
  ALLOW_IAM_CHANGES=true ALLOW_DDB_CHANGES=true
reset_fixtures
printf 'Security Group Changes\nResources\n' > "$FX/shared-infra-stack.diff"
run_case "security group change fails without the flag" nonzero "IAM or security group change"
reset_fixtures
echo '{"Outputs":{"ApiUrl":{"Value":{"Ref":"Api"}}}}' > "$FX/shared-infra-stack.new.json"
echo "tenant-template-stack-basic" > "$FX/imports-E-Api"
run_case "dropped export with an importer fails" nonzero "export removed from the output"

reset_fixtures
python3 - "$FX/ssm.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d.pop("/edforge/prod/cdk/CDK_PARAM_STAGE"); json.dump(d, open(p, "w"))
PY
run_case "seeded key missing from SSM fails the env gate" nonzero "seeded key not loaded: CDK_PARAM_STAGE"
reset_fixtures
run_case "no manifest fails the env gate" nonzero "no seed manifest" FAKE_MANIFEST=
reset_fixtures
run_case "SBT script jobs in the build env is refused" nonzero "must not be set on a runner build" CDK_PARAM_SBT_SCRIPT_JOBS=true

reset_fixtures
run_case "controlplane-stack is not allowed" nonzero "not in the runner allowlist" STACKS=controlplane-stack

reset_fixtures
run_case "deploy passes --exclusively and checks health after each stack" 0 "health: after-tenant-template-stack-basic" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc
if grep -q "shared-infra-stack --prebuilt-bundles --exclusively" "$FX/deploy-calls" \
  && grep -q "tenant-template-stack-basic --prebuilt-bundles --exclusively" "$FX/deploy-calls"; then
  echo "  PASS: deploy steps carry --exclusively"; PASS=$((PASS + 1))
else
  echo "  FAIL: deploy steps carry --exclusively"; FAIL=$((FAIL + 1))
fi

reset_fixtures
run_case "an alarm after the first stack stops the second" nonzero "unhealthy after shared-infra-stack" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc FAKE_ALARM_ON_CALL=2
if ! grep -q "^tenant-template-stack-basic --prebuilt-bundles --exclusively" "$FX/deploy-calls"; then
  echo "  PASS: second stack was not deployed"; PASS=$((PASS + 1))
else
  echo "  FAIL: second stack was deployed after an alarm"; FAIL=$((FAIL + 1))
fi

reset_fixtures
run_case "an alarm before the deploy deploys nothing" nonzero "unhealthy before the deploy" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc FAKE_ALARM_ON_CALL=1

reset_fixtures
run_case "deploy with a looser IAM flag than its diff build is refused" nonzero "ALLOW_IAM_CHANGES differs" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc ALLOW_IAM_CHANGES=true

# ---- #1586: post-deploy smoke + receipt ----
check_receipt() {
  local name="$1" pattern="$2" file="$FX/receipt"
  if [[ -f "$file" ]] && grep -qE "$pattern" "$file" && ! grep -qE "https?://|ops-mailbox|app\.example" "$file"; then
    echo "  PASS: $name"; PASS=$((PASS + 1))
  else
    echo "  FAIL: $name"; FAIL=$((FAIL + 1)); [[ -f "$file" ]] && sed 's/^/      | /' "$file"
  fi
}

reset_fixtures
run_case "a green deploy runs the smoke after every stack" 0 "smoke: 5/5 passed" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc RECEIPT_DRY_RUN_OUT="$FX/receipt"
check_receipt "green receipt with commit, stacks, health and smoke" \
  "Deploy receipt: GREEN.*commit .aaaaaaaaaaaa."
check_receipt "green receipt counts 5/5 smoke checks" "5/5 checks passed"

reset_fixtures
run_case "a failing smoke check fails the build" nonzero "post-deploy smoke failed" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc FAKE_SMOKE=fail RECEIPT_DRY_RUN_OUT="$FX/receipt"
check_receipt "red receipt after a failing smoke" "Deploy receipt: RED"
check_receipt "red receipt lists the failed smoke check" "finance: agreements \\(500\\)"

reset_fixtures
run_case "a failed stack deploy skips the smoke" nonzero "deploy failed for tenant-template-stack-basic" \
  MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc FAIL_STACK=tenant-template-stack-basic RECEIPT_DRY_RUN_OUT="$FX/receipt"
check_receipt "red receipt after a failed deploy" "tenant-template-stack-basic. deploy failed"
check_receipt "red receipt says the smoke did not run" "smoke did not run"
if [[ ! -f "$FX/smoke-calls" ]]; then
  echo "  PASS: smoke not run after a failed deploy"; PASS=$((PASS + 1))
else
  echo "  FAIL: smoke ran after a failed deploy"; FAIL=$((FAIL + 1))
fi

reset_fixtures
run_case "a diff build posts no receipt and runs no smoke" 0 "MODE=diff: no deploy" RECEIPT_DRY_RUN_OUT="$FX/receipt"
if [[ ! -f "$FX/receipt" && ! -f "$FX/smoke-calls" ]]; then
  echo "  PASS: no receipt or smoke for a diff"; PASS=$((PASS + 1))
else
  echo "  FAIL: a diff posted a receipt or ran the smoke"; FAIL=$((FAIL + 1))
fi

reset_fixtures
run_case "secrets never reach the output" 0 "gate env: OK"
if ! env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=diff STACKS=all-basic-ordered \
  FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
  CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$(mktemp -d "$WORK/state.XXXX")" \
  bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' run" 2>&1 \
  | grep -qE "ops-mailbox|app\.example"; then
  echo "  PASS: loaded SSM values are absent from the output"; PASS=$((PASS + 1))
else
  echo "  FAIL: a loaded SSM value appeared in the output"; FAIL=$((FAIL + 1))
fi

echo ""
echo "==> Summary: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
