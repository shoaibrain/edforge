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
cp "$SRC"/scripts/deploy/codebuild-run.sh "$SRC"/scripts/deploy/diff-gates.py "$SRC"/scripts/deploy/redact-stream.pl "$SRC"/scripts/deploy/inspect.sh "$T/scripts/deploy/"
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
exit 0
EOF
# Stand-in for the read-only health check.
cat > "$T/scripts/operations/aws-monitor-check.sh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$FX/health-calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FX/health-calls"
if [[ "$n" == "${FAKE_ALARM_ON_CALL:-0}" ]]; then echo "    - SomeAlarm: state=ALARM"; else echo "    - SomeAlarm: state=OK"; fi
EOF
chmod +x "$T/scripts/deploy.sh" "$T/scripts/operations/aws-monitor-check.sh"

# Stand-in for the aws CLI.
cat > "$WORK/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FX/aws-calls"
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

# Stand-in for npx running the post-deploy smoke. It echoes its secret inputs
# on purpose, so the redaction is tested, and fails if the env file is still
# on disk while it runs.
cat > "$WORK/bin/npx" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FX/npx-calls"
for v in EDFORGE_API_BASE SMOKE_USER_POOL_ID SMOKE_CLIENT_ID SMOKE_USERNAME SMOKE_PASSWORD SMOKE_SCHOOL_ID SMOKE_TENANT_NAME; do
  [[ -n "${!v:-}" ]] || { echo "stub: $v is unset"; exit 3; }
done
[[ ! -e "$EDFORGE_RUNNER_STATE_DIR/smoke.env" ]] || { echo "stub: smoke.env still on disk"; exit 3; }
if [[ "$*" == *post-deploy-roles.ts* ]]; then
  [[ -n "${SMOKE_PERSONAS_KEY:-}" ]] || { echo "stub: SMOKE_PERSONAS_KEY is unset"; exit 3; }
  [[ ! -e "$EDFORGE_RUNNER_STATE_DIR/roles.env" ]] || { echo "stub: roles.env still on disk"; exit 3; }
  echo "debug $SMOKE_PERSONAS_KEY"
  if [[ -n "${FAKE_ROLES_FAIL:-}" ]]; then
    echo "  FAIL parent     GET /finance/schools/{schoolId}/payments 200 (want deny)"
    echo "  FAIL leak@example.com GET /x 200 (want deny)"
    echo "ROLES_RESULT passed=9 total=10"
    exit 1
  fi
  echo "ROLES_RESULT passed=10 total=10"
  exit 0
fi
echo "debug $SMOKE_PASSWORD $SMOKE_USERNAME $SMOKE_TENANT_NAME $EDFORGE_API_BASE"
printf '%s' "$SMOKE_PASSWORD" > "$FX/smoke-password-seen"
[[ -n "${FAKE_SMOKE_SILENT:-}" ]] && exit 0
if [[ -n "${FAKE_SMOKE_FAIL:-}" ]]; then
  echo "  FAIL academics GET /academics/sections 500"
  echo "SMOKE_RESULT passed=2 total=3"
  exit 1
fi
echo "  pass identity GET /users/me 200"
echo "SMOKE_RESULT passed=3 total=3"
EOF
chmod +x "$WORK/bin/npx"
cat > "$WORK/bin/npm" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FX/npm-calls"
EOF
chmod +x "$WORK/bin/npm"

FX="$WORK/fx"
export FX
API_OUT='{"Outputs":{"ApiUrl":{"Value":{"Ref":"Api"},"Export":{"Name":"E-Api"}}}}'

reset_fixtures() {
  rm -f "$FX"/* "$T"/server/cdk.out/*
  cat > "$FX/ssm.json" <<'EOF'
{"/edforge/prod/cdk/CDK_PARAM_SYSTEM_ADMIN_EMAIL": "ops-mailbox",
 "/edforge/prod/cdk/CDK_PARAM_CORS_ALLOWED_ORIGINS": "https://app.example",
 "/edforge/prod/cdk/CDK_PARAM_STAGE": "prod",
 "/edforge/prod/smoke/USERNAME": "smoke-login-fixture",
 "/edforge/prod/smoke/PASSWORD": "Pa55-smoke-fixture",
 "/edforge/prod/smoke/SCHOOL_ID": "school-fixture-id",
 "/edforge/prod/smoke/TENANT_NAME": "qa-tenant-fixture",
 "/edforge/prod/smoke/PERSONAS_KEY": "edfp2.gfixture.personas-key-fixture"}
EOF
  for s in shared-infra-stack tenant-template-stack-basic; do
    printf 'Resources\n[~] AWS::Lambda::Function Fn Fn1 \n' > "$FX/$s.diff"
    echo '{"Outputs":{}}' > "$FX/$s.new.json"
  done
  echo "$API_OUT" > "$FX/shared-infra-stack.new.json"
  echo "$API_OUT" > "$FX/shared-infra-stack.deployed.json"
  echo '{"Stacks":[{"Outputs":[{"OutputKey":"ApiUrl","ExportName":"E-Api"},{"OutputKey":"TenantApiLambdaUrl","OutputValue":"https://api-fixture.example.test/prod"}]}]}' > "$FX/shared-infra-stack.describe.json"
  echo '{"Stacks":[{"Outputs":[{"OutputKey":"TenantUserpoolId","OutputValue":"ap-south-1_PoolFixture"},{"OutputKey":"UserPoolClientId","OutputValue":"client-fixture-id"}]}]}' > "$FX/tenant-template-stack-basic.describe.json"
}

# run_case <name> <expected rc: 0|nonzero> <expected output regex> [ENV=value ...]
run_case() {
  local name="$1" want="$2" pattern="$3" rc=0 out state
  shift 3
  state="$(mktemp -d "$WORK/state.XXXX")"
  out="$(env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=diff STACKS=all-basic-ordered \
    RUNNER_PROJECT_NAME=edforge-deploy-runner FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
    CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$state" "$@" \
    bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' run" 2>&1)" || rc=$?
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

# check <name> <bash condition>
check() {
  if eval "$2"; then echo "  PASS: $1"; PASS=$((PASS + 1)); else echo "  FAIL: $1"; FAIL=$((FAIL + 1)); fi
}
# receipt <state dir> [MODE]: the DEPLOY_RECEIPT the build would export.
receipt() {
  env MODE="${2:-deploy}" EDFORGE_RUNNER_STATE_DIR="$1" bash "$T/scripts/deploy/codebuild-run.sh" receipt
}
DEPLOY_ENV=(MODE=deploy DIFF_BUILD_ID=edforge-deploy-runner:abc)
SMOKE_LEAF_NAMES="/edforge/prod/smoke/USERNAME /edforge/prod/smoke/PASSWORD /edforge/prod/smoke/SCHOOL_ID /edforge/prod/smoke/TENANT_NAME"

reset_fixtures
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "deploy ends with a passing read-only smoke" 0 "SMOKE_RESULT passed=3 total=3" "${DEPLOY_ENV[@]}" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE"
check "the smoke ran once" '[[ "$(wc -l < "$FX/npx-calls")" -eq 1 ]] && grep -q "post-deploy-readonly.ts" "$FX/npx-calls"'
check "smoke reads exactly the profile's four smoke leaves" '[[ "$(grep "/smoke/" "$FX/aws-calls")" == "ssm get-parameters --names $SMOKE_LEAF_NAMES --with-decryption --output json" ]]'
check "smoke result is recorded" 'grep -qx "smoke post-deploy 0 3/3" "$SMOKE_STATE/results"'
check "no smoke env or output file is left behind" '[[ ! -e "$SMOKE_STATE/smoke.env" && ! -e "$SMOKE_STATE/smoke.out" ]]'
check "receipt is GREEN" '[[ "$(receipt "$SMOKE_STATE")" == "health=ok;smoke=3/3;verdict=GREEN" ]]'

reset_fixtures
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "a failing smoke fails the deploy build" nonzero "post-deploy smoke failed" "${DEPLOY_ENV[@]}" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE" FAKE_SMOKE_FAIL=1
check "receipt is RED after a failing smoke" '[[ "$(receipt "$SMOKE_STATE")" == "health=ok;smoke=2/3;verdict=RED" ]]'

reset_fixtures
python3 - "$FX/ssm.json" "$FX" <<'PY2'
import json, sys
p, fx = sys.argv[1:]
d = json.load(open(p))
d["/edforge/prod/smoke/PASSWORD"] = "Pa55-smoke-fixture" + '$HOME`touch ' + fx + '/pwned`$(touch ' + fx + '/pwned)"\'\\'
json.dump(d, open(p, "w"))
open(fx + "/smoke-password-expected", "w").write(d["/edforge/prod/smoke/PASSWORD"])
PY2
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "a smoke password with shell metacharacters passes" 0 "SMOKE_RESULT passed=3 total=3" "${DEPLOY_ENV[@]}" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE"
check "the smoke receives a password with \$, backticks and quotes literally" 'cmp -s "$FX/smoke-password-expected" "$FX/smoke-password-seen" && [[ ! -e "$FX/pwned" ]]'

reset_fixtures
run_case "a smoke that prints no result fails the deploy build" nonzero "post-deploy smoke failed" "${DEPLOY_ENV[@]}" FAKE_SMOKE_SILENT=1

reset_fixtures
python3 - "$FX/ssm.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d.pop("/edforge/prod/smoke/PASSWORD"); json.dump(d, open(p, "w"))
PY
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "missing smoke config fails the deploy build" nonzero "smoke config missing: SMOKE_PASSWORD" "${DEPLOY_ENV[@]}" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE"
check "the smoke did not run without its config" '[[ ! -e "$FX/npx-calls" ]]'
check "receipt is RED with smoke=missing" '[[ "$(receipt "$SMOKE_STATE")" == "health=ok;smoke=missing;verdict=RED" ]]'

reset_fixtures
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "an alarm stops the deploy before the smoke" nonzero "unhealthy after shared-infra-stack" "${DEPLOY_ENV[@]}" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE" FAKE_ALARM_ON_CALL=2
check "no smoke after a failed health check" '[[ ! -e "$FX/npx-calls" ]]'
check "receipt is RED without a smoke" '[[ "$(receipt "$SMOKE_STATE")" == "health=unhealthy;smoke=n/a;verdict=RED" ]]'

reset_fixtures
SMOKE_STATE="$(mktemp -d "$WORK/state.XXXX")"
run_case "MODE=diff never runs the smoke" 0 "MODE=diff: no deploy" EDFORGE_RUNNER_STATE_DIR="$SMOKE_STATE"
check "MODE=diff reads no smoke parameter and calls no smoke" '! grep -q "/smoke/" "$FX/aws-calls" && [[ ! -e "$FX/npx-calls" ]]'
check "MODE=diff emits no receipt" '[[ -z "$(receipt "$SMOKE_STATE" diff)" ]]'

reset_fixtures
SMOKE_OUT="$(env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod STACKS=all-basic-ordered "${DEPLOY_ENV[@]}" \
  RUNNER_PROJECT_NAME=edforge-deploy-runner FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
  CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$(mktemp -d "$WORK/state.XXXX")" \
  bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' run" 2>&1)" || true
check "smoke secrets, ids and the API host never reach the output" \
  '! grep -qE "Pa55-smoke-fixture|smoke-login-fixture|qa-tenant-fixture|school-fixture-id|api-fixture\.example\.test|PoolFixture|client-fixture-id" <<< "$SMOKE_OUT" && grep -q "^debug <redacted>" <<< "$SMOKE_OUT"'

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

# retest_run <state dir> [ENV=value ...]: preflight + run of a MODE=retest build.
retest_run() {
  local state="$1"; shift
  env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=retest STACKS=all-basic-ordered \
    RUNNER_PROJECT_NAME=edforge-deploy-runner CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'b%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$state" "$@" \
    bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' emulation && bash '$T/scripts/deploy/codebuild-run.sh' packages && bash '$T/scripts/deploy/codebuild-run.sh' run" 2>&1
}
retest_receipt() {
  env MODE=retest EDFORGE_RUNNER_STATE_DIR="$1" bash "$T/scripts/deploy/codebuild-run.sh" retest-receipt
}

reset_fixtures
RT_STATE="$(mktemp -d "$WORK/state.XXXX")"
RT_OUT="$(retest_run "$RT_STATE")" && RT_RC=0 || RT_RC=$?
check "MODE=retest passes with smoke and roles green" '[[ "$RT_RC" -eq 0 ]]'
check "MODE=retest diffs and deploys nothing and loads no CDK config" '[[ ! -e "$FX/deploy-calls" ]] && ! grep -q "/cdk/" "$FX/aws-calls"'
check "MODE=retest builds shared-types (the smoke imports it) and nothing else" '[[ "$(cat "$FX/npm-calls")" == "run build:shared-types" ]]'
check "MODE=retest runs the smoke, then the roles retest" '[[ "$(wc -l < "$FX/npx-calls")" -eq 2 ]] && head -n1 "$FX/npx-calls" | grep -q post-deploy-readonly.ts && tail -n1 "$FX/npx-calls" | grep -q post-deploy-roles.ts'
check "the persona key never reaches the output" '! grep -q "personas-key-fixture" <<< "$RT_OUT" && grep -q "^debug <redacted>" <<< "$RT_OUT"'
check "no roles env file is left behind" '[[ ! -e "$RT_STATE/roles.env" && ! -e "$RT_STATE/roles.out" ]]'
check "retest receipt is GREEN" '[[ "$(retest_receipt "$RT_STATE")" == "smoke=3/3;roles=10/10;verdict=GREEN" ]]'
check "a retest build emits no deploy receipt" '[[ -z "$(env MODE=retest EDFORGE_RUNNER_STATE_DIR="$RT_STATE" bash "$T/scripts/deploy/codebuild-run.sh" receipt)" ]]'

reset_fixtures
RT_STATE="$(mktemp -d "$WORK/state.XXXX")"
RT_OUT="$(retest_run "$RT_STATE" FAKE_ROLES_FAIL=1)" && RT_RC=0 || RT_RC=$?
check "a failing role check fails the retest" '[[ "$RT_RC" -ne 0 ]] && grep -q "post-deploy retest failed" <<< "$RT_OUT"'
check "retest-failures lists the failed role check without timing and drops unsafe lines" \
  '[[ "$(env MODE=retest EDFORGE_RUNNER_STATE_DIR="$RT_STATE" bash "$T/scripts/deploy/codebuild-run.sh" retest-failures)" == "parent GET /finance/schools/{schoolId}/payments 200 (want deny)" ]]'
check "retest receipt is RED after a role failure" '[[ "$(retest_receipt "$RT_STATE")" == "smoke=3/3;roles=9/10;verdict=RED" ]]'

reset_fixtures
python3 - "$FX/ssm.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d.pop("/edforge/prod/smoke/PERSONAS_KEY"); json.dump(d, open(p, "w"))
PY
RT_STATE="$(mktemp -d "$WORK/state.XXXX")"
RT_OUT="$(retest_run "$RT_STATE")" && RT_RC=0 || RT_RC=$?
check "a missing persona key fails the retest" '[[ "$RT_RC" -ne 0 ]] && grep -q "smoke config missing: SMOKE_PERSONAS_KEY" <<< "$RT_OUT"'
check "retest receipt is RED with roles=missing" '[[ "$(retest_receipt "$RT_STATE")" == "smoke=3/3;roles=missing;verdict=RED" ]]'

reset_fixtures
printf 'Resources\n[~] AWS::Lambda::Function Fn Fn1 \n[~] AWS::ApiGateway::RestApi Api Api1 \n' > "$FX/shared-infra-stack.diff"
DC_STATE="$(mktemp -d "$WORK/state.XXXX")"
DC_OUT="$(env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=diff STACKS=all-basic-ordered \
  RUNNER_PROJECT_NAME=edforge-deploy-runner FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
  CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$DC_STATE" \
  bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight >/dev/null && bash '$T/scripts/deploy/codebuild-run.sh' run >/dev/null && bash '$T/scripts/deploy/codebuild-run.sh' diff-class")"
check "diff-class marks an API change other and a code update function-only" \
  '[[ "$DC_OUT" == "shared-infra-stack:other;tenant-template-stack-basic:function-only" ]]'

reset_fixtures
DIFF_SUMMARY_STATE="$(mktemp -d "$WORK/state.XXXX")"
DIFF_SUMMARY_OUT="$(env PATH="$WORK/bin:$PATH" FX="$FX" RUNNER_PROFILE=prod PROFILE=prod MODE=diff STACKS=all-basic-ordered \
  RUNNER_PROJECT_NAME=edforge-deploy-runner FAKE_MANIFEST="CDK_PARAM_STAGE,CDK_PARAM_SYSTEM_ADMIN_EMAIL,CDK_PARAM_CORS_ALLOWED_ORIGINS" \
  CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'a%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$DIFF_SUMMARY_STATE" \
  bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight >/dev/null && bash '$T/scripts/deploy/codebuild-run.sh' run >/dev/null && bash '$T/scripts/deploy/codebuild-run.sh' diff-summary")"
if [[ "$DIFF_SUMMARY_OUT" == "shared-infra-stack:+0~1-0:pass;tenant-template-stack-basic:+0~1-0:pass" ]]; then
  echo "  PASS: diff-summary emits compact sanitized stack counts"; PASS=$((PASS + 1))
else
  echo "  FAIL: diff-summary emitted '$DIFF_SUMMARY_OUT'"; FAIL=$((FAIL + 1))
fi

# MODE=inspect: a named read-only check, counts only, nothing built, diffed or deployed.
mkdir -p "$WORK/inspect-bin"
cat > "$WORK/inspect-bin/aws" <<'AWSEOF'
#!/usr/bin/env bash
echo "$*" >> "$FX/inspect-aws-calls"
case "$*" in
  "sqs list-queues"*) echo '{"QueueUrls":["https://sqs.example.invalid/000000000000/edforge-finance-webhook-dlq","https://sqs.example.invalid/000000000000/edforge-jobs"]}' ;;
  "sqs get-queue-attributes"*) echo '{"Attributes":{"ApproximateNumberOfMessages":"3","ApproximateNumberOfMessagesNotVisible":"1"}}' ;;
  "dynamodb list-tables"*) echo '{"TableNames":["edforge-finance-basic","unrelated"]}' ;;
  "dynamodb describe-table"*) echo '{"Table":{"TableStatus":"ACTIVE","ItemCount":120,"GlobalSecondaryIndexes":[{"IndexName":"GSI4","IndexStatus":"ACTIVE","ItemCount":0}]}}' ;;
  "cloudwatch describe-alarms"*) echo '{"MetricAlarms":[]}' ;;
  "cloudwatch list-metrics --namespace AWS/Lambda"*) echo '{"Metrics":[{"Dimensions":[{"Name":"FunctionName","Value":"edforge-identity-prod"}]},{"Dimensions":[{"Name":"FunctionName","Value":"unrelated"}]}]}' ;;
  "cloudwatch list-metrics --namespace AWS/ApiGateway"*) echo '{"Metrics":[{"Dimensions":[{"Name":"ApiName","Value":"edforge-api-prod"}]}]}' ;;
  "cloudwatch list-metrics --namespace AWS/SQS"*) echo '{"Metrics":[{"Dimensions":[{"Name":"QueueName","Value":"edforge-analytics-aggregator-dlq"}]},{"Dimensions":[{"Name":"QueueName","Value":"edforge-jobs"}]}]}' ;;
  "ce get-cost-and-usage"*"Key=SERVICE"*) echo '{"ResultsByTime":[{"TimePeriod":{"Start":"2026-11-01"},"Groups":[{"Keys":["Amazon DynamoDB"],"Metrics":{"UnblendedCost":{"Amount":"1.234"}}},{"Keys":["AWS Lambda"],"Metrics":{"UnblendedCost":{"Amount":"0.001"}}}]},{"TimePeriod":{"Start":"2026-12-01"},"Groups":[{"Keys":["AmazonCloudWatch"],"Metrics":{"UnblendedCost":{"Amount":"2.5"}}}]}]}' ;;
  "ce get-cost-and-usage"*"Key=USAGE_TYPE"*) echo '{"ResultsByTime":[{"TimePeriod":{"Start":"2026-12-01"},"Groups":[{"Keys":["APS3-CW:AlarmMonitorUsage"],"Metrics":{"UnblendedCost":{"Amount":"0.80"}}}]}]}' ;;
  "logs describe-log-groups --next-token"*) echo '{"logGroups":[{"logGroupName":"/aws/lambda/edforge-finance-basic-api","storedBytes":5000000,"retentionInDays":2557}]}' ;;
  "logs describe-log-groups"*) echo '{"logGroups":[{"logGroupName":"/aws/lambda/edforge-identity-basic-api","storedBytes":12000000},{"logGroupName":"bad name$x","storedBytes":1}],"nextToken":"t2"}' ;;
  "cloudwatch get-metric-statistics --namespace AWS/Logs"*) echo '{"Datapoints":[{"Sum":3000000.0}]}' ;;
  "cloudwatch get-metric-statistics --namespace AWS/SQS"*) echo '{"Datapoints":[{"Timestamp":"2026-12-10T00:00:00+00:00","Sum":24.0},{"Timestamp":"2026-12-11T00:00:00+00:00","Sum":0.0},{"Timestamp":"2026-12-12T00:00:00+00:00","Sum":3.0}]}' ;;
  "cloudwatch get-metric-statistics"*) echo '{"Datapoints":[{"Sum":2.0},{"Sum":1.0}]}' ;;
  *) echo "unexpected aws call: $*" >&2; exit 1 ;;
esac
AWSEOF
chmod +x "$WORK/inspect-bin/aws"
inspect_run() {
  local state="$1" check="$2"; shift 2
  env PATH="$WORK/inspect-bin:$PATH" FX="$FX" AWS_REGION=ap-south-1 RUNNER_PROFILE=prod PROFILE=prod MODE=inspect INSPECT_CHECK="$check" STACKS=all-basic-ordered \
    RUNNER_PROJECT_NAME=edforge-deploy-runner CODEBUILD_RESOLVED_SOURCE_VERSION="$(printf 'b%.0s' {1..40})" EDFORGE_RUNNER_STATE_DIR="$state" "$@" \
    bash -c "bash '$T/scripts/deploy/codebuild-run.sh' preflight && bash '$T/scripts/deploy/codebuild-run.sh' emulation && bash '$T/scripts/deploy/codebuild-run.sh' packages && bash '$T/scripts/deploy/codebuild-run.sh' run && bash '$T/scripts/deploy/codebuild-run.sh' inspect-result" 2>&1
}
reset_fixtures
IN_STATE="$(mktemp -d "$WORK/state.XXXX")"
IN_OUT="$(inspect_run "$IN_STATE" dlq)" && IN_RC=0 || IN_RC=$?
check "MODE=inspect dlq passes and reports queue depth by name" '[[ "$IN_RC" -eq 0 ]] && grep -q "^queue edforge-finance-webhook-dlq visible=3 inflight=1" <<< "$IN_OUT"'
check "MODE=inspect skips non-dead-letter queues and prints no account id or URL" '! grep -q "edforge-jobs" <<< "$IN_OUT" && ! grep -q "000000000000\|https://" <<< "$IN_OUT"'
check "MODE=inspect builds, diffs and deploys nothing and loads no CDK config" '[[ ! -e "$FX/deploy-calls" && ! -e "$FX/npm-calls" ]] && ! grep -q "ssm" "$FX/inspect-aws-calls"'
check "inspect-result is one pipe-joined safe line" '[[ "$(tail -n1 <<< "$IN_OUT")" == "queue edforge-finance-webhook-dlq visible=3 inflight=1|dead-letter queues checked=1" ]]'
IN_TABLES="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" tables)" && IN_TRC=0 || IN_TRC=$?
check "MODE=inspect tables reports table and index item counts without reading items" '[[ "$IN_TRC" -eq 0 ]] && grep -q "^gsi edforge-finance-basic GSI4 status=ACTIVE items=0" <<< "$IN_TABLES" && ! grep -q "scan\|query\|get-item" "$FX/inspect-aws-calls"'
IN_BAD="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" scan-everything)" && IN_BRC=0 || IN_BRC=$?
check "MODE=inspect refuses a check outside the allowlist" '[[ "$IN_BRC" -ne 0 ]] && grep -q "INSPECT_CHECK must be" <<< "$IN_BAD"'
IN_ERR="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" errors)" && IN_ERC=0 || IN_ERC=$?
check "MODE=inspect errors reports per-function and API counts from metrics only" '[[ "$IN_ERC" -eq 0 ]] && grep -q "^lambda edforge-identity-prod invocations=3 errors=3 throttles=3" <<< "$IN_ERR" && grep -q "^api edforge-api-prod 4xx=3 5xx=3" <<< "$IN_ERR" && ! grep -q "unrelated" <<< "$IN_ERR" && ! grep -q "filter-log-events\|get-log-events" "$FX/inspect-aws-calls"'
IN_COST="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" cost)" && IN_CRC=0 || IN_CRC=$?
check "MODE=inspect cost reports the bill by service and usage type from Cost Explorer only" '[[ "$IN_CRC" -eq 0 ]] && grep -q "^month 2026-11 total usd=1.23 services=1" <<< "$IN_COST" && grep -q "^cost 2026-11 Amazon DynamoDB usd=1.23" <<< "$IN_COST" && ! grep -q "AWS Lambda" <<< "$IN_COST" && grep -q "^usage .* APS3-CW:AlarmMonitorUsage usd=0.80" <<< "$IN_COST" && [[ "$(grep -c "^ce get-cost-and-usage --region us-east-1" "$FX/inspect-aws-calls")" -eq 2 ]]'
IN_LOGS="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" logs)" && IN_LRC=0 || IN_LRC=$?
check "MODE=inspect logs reports log-group sizes and retention without reading any log line" '[[ "$IN_LRC" -eq 0 ]] && grep -q "^log groups=2 stored mb=17.0 without retention=1" <<< "$IN_LOGS" && grep -q "^group /aws/lambda/edforge-identity-basic-api stored mb=12.0 in7d mb=3.0 keep=never" <<< "$IN_LOGS" && grep -q "keep=2557" <<< "$IN_LOGS" && ! grep -q "bad name" <<< "$IN_LOGS" && ! grep -q "filter-log-events\|get-log-events" "$FX/inspect-aws-calls"'
IN_HIST="$(inspect_run "$(mktemp -d "$WORK/state.XXXX")" dlq-history)" && IN_HRC=0 || IN_HRC=$?
check "MODE=inspect dlq-history reports daily sent counts for dead-letter queues only, without receiving anything" '[[ "$IN_HRC" -eq 0 ]] && grep -q "^sent edforge-analytics-aggregator-dlq 2026-12-12 messages=3" <<< "$IN_HIST" && grep -q "2026-12-10 messages=24" <<< "$IN_HIST" && ! grep -q "2026-12-11" <<< "$IN_HIST" && ! grep -q "edforge-jobs" <<< "$IN_HIST" && ! grep -q "receive-message\|purge" "$FX/inspect-aws-calls"'

echo ""
echo "==> Summary: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
