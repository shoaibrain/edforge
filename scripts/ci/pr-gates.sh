#!/usr/bin/env bash
# Backend PR gates for Google Cloud Build (cloudbuild-pr.yaml).
# Mirrors the node jobs of .github/workflows/pr-gates.yml (path filters and
# gate commands) and adds the per-service nest build (the service typecheck; bare
# `tsc --noEmit` in server/application fails on main today) and full service Jest.
#
# Usage:
#   bash scripts/ci/pr-gates.sh              # base from $CI_BASE_SHA, else full run
#   bash scripts/ci/pr-gates.sh --plan       # print which gates would run, run none
#   bash scripts/ci/pr-gates.sh --self-test  # check the path filters, run no gate
#   PR_GATES_PY_ONLY=1 bash scripts/ci/pr-gates.sh  # authorizer python gate only (python image)
#
# Fail-safe: when the changed-file list cannot be computed, every gate runs.
set -euo pipefail

MODE="run"
case "${1:-}" in
  --plan) MODE="plan" ;;
  --self-test) MODE="self-test" ;;
  "") ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

# Sets F_* flags from a newline-separated file list, or ALL to enable everything.
compute_flags() {
  local files="$1"
  match() {
    if [[ "$files" == "ALL" ]] || grep -qE "$1" <<<"$files"; then echo 1; else echo 0; fi
  }
  F_CDK=$(match '^(server/(bin|lib|tsconfig|package\.json)|package(-lock)?\.json)')
  F_ROUTES=$(match '^(server/(lib/(tenant-api|route-map|shared-infra|utilities|tenant-template)|application/microservices/.+\.controller\.ts)|scripts/(openapi|check-route-drift)|package(-lock)?\.json)')
  F_AUTHZ=$(match '^(server/application/microservices/.+\.(controller|guard)\.ts|scripts/audit/|package(-lock)?\.json)')
  F_ABAC=$(match '^(server/application/(microservices|libs)/|packages/shared-types/|package(-lock)?\.json)')
  F_FINANCE=$(match '^(server/application/microservices/finance/|server/lib/finance-reconciliation/|packages/shared-types/|scripts/operations/finance-|package(-lock)?\.json)')
  F_PDF=$(match '^(packages/(pdf-renderer|shared-types)/|package(-lock)?\.json)')
  F_ESLINT=$(match '^(server/|packages/|eslint\.config\.mjs|package(-lock)?\.json|scripts/ci/pr-gates\.sh|cloudbuild-pr\.yaml)')
  F_SERVICES=$(match '^(server/application/|packages/|scripts/ci/import-cycles|package(-lock)?\.json)')
  F_AUTH_PY=$(match '^server/lib/shared-infra/layers')
  F_ENV_SCRIPTS=$(match '^scripts/(env|operations/aws-monitor-check)')
  F_SCRIPTS=$(match '^(scripts/|package(-lock)?\.json)')
  F_GSI=$(match '^(server/(application|lib)/|scripts/|package(-lock)?\.json)')
  F_NODE_ANY=0
  for v in "$F_CDK" "$F_ROUTES" "$F_AUTHZ" "$F_ABAC" "$F_FINANCE" "$F_PDF" "$F_ESLINT" "$F_SERVICES" "$F_SCRIPTS" "$F_GSI"; do
    [[ "$v" == 1 ]] && F_NODE_ANY=1
  done
  return 0
}

# Prints the changed .ts files under server/application (relative to it) for `jest --findRelatedTests`,
# which selects every spec that imports them in any service, libs/ or test/. Prints ALL when the
# full suite is needed: libs, test or Jest config, shared packages, dependencies, a non-.ts file
# in the services, or an unknown base.
jest_scope() {
  local files="$1" out="" f
  [[ "$files" == "ALL" ]] && { echo ALL; return; }
  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    if [[ "$f" =~ ^server/application/microservices/[a-z-]+/.+\.ts$ ]]; then
      out="${out:+$out }${f#server/application/}"
    elif [[ "$f" =~ ^(server/application/|packages/|package(-lock)?\.json$) ]]; then
      echo ALL; return
    fi
  done <<< "$files"
  echo "${out:-ALL}"
}
# Specs that scan source files instead of importing them (coverage gates such as audited-write or the
# finance event registry), so the import graph misses them. Found at run time, so a new gate is covered
# without editing this list; relative to server/application. Integration/e2e and the GSI specs (F_GSI) excluded.
jest_always() {
  (cd server/application && grep -rlE 'readdirSync|readFileSync|\bglob\b' --include='*.spec.ts' microservices libs test 2>/dev/null) \
    | grep -vE '(^|/)node_modules/|integration|e2e|gsi-tenant-prefix\.spec|gsi-reads-tenant-bound\.spec' | sort
  echo test/access-harness.spec.ts
}

if [[ "$MODE" == "self-test" ]]; then
  fail=0
  check() { # name, files, flag, expected
    compute_flags "$2"
    local got="${!3}"
    if [[ "$got" != "$4" ]]; then echo "FAIL: $1 ($3=$got, want $4)" >&2; fail=1; else echo "ok: $1"; fi
  }
  check "docs only skips node gates" "docs/README.md" F_NODE_ANY 0
  check "controller change runs routes" "server/application/microservices/academics/src/x.controller.ts" F_ROUTES 1
  check "finance service runs finance" "server/application/microservices/finance/src/a.ts" F_FINANCE 1
  check "cdk lib runs cdk" "server/lib/tenant-template/x.ts" F_CDK 1
  check "lockfile runs services" "package-lock.json" F_SERVICES 1
  check "docs only skips services" "docs/a.md" F_SERVICES 0
  check "unknown base runs all" "ALL" F_PDF 1
  check "lambda change runs gsi tenant prefix" "server/lib/analytics/lambda/a.ts" F_GSI 1
  check "script change runs gsi tenant prefix" "scripts/tenant/a.ts" F_GSI 1
  check "docs only skips gsi tenant prefix" "docs/a.md" F_GSI 0
  scope() { local got; got="$(jest_scope "$2")"; if [[ "$got" != "$3" ]]; then echo "FAIL: $1 (jest scope '$got', want '$3')" >&2; fail=1; else echo "ok: $1"; fi; }
  scope "service change lists its files" $'server/application/microservices/academics/src/a.ts
docs/x.md' "microservices/academics/src/a.ts"
  scope "two services list both" $'server/application/microservices/academics/src/a.ts
server/application/microservices/finance/src/b.ts' "microservices/academics/src/a.ts microservices/finance/src/b.ts"
  scope "non-ts service file runs all jest" "server/application/microservices/academics/src/a.json" "ALL"
  scope "libs change runs all jest" $'server/application/microservices/academics/src/a.ts
server/application/libs/x.ts' "ALL"
  scope "test folder runs all jest" "server/application/test/a.spec.ts" "ALL"
  scope "shared types run all jest" "packages/shared-types/src/a.ts" "ALL"
  scope "lockfile runs all jest" "package-lock.json" "ALL"
  scope "jest config runs all jest" "server/application/jest.config.js" "ALL"
  scope "unknown base runs all jest" "ALL" "ALL"
  always="$(jest_always)"
  if grep -qx 'microservices/identity/src/common/services/audited-write.coverage.spec.ts' <<<"$always" \
     && grep -qx 'test/cross-tenant-routes.spec.ts' <<<"$always" \
     && ! grep -q 'gsi-tenant-prefix' <<<"$always"; then
    echo "ok: source-scanning specs always run"
  else
    echo "FAIL: source-scanning spec list is missing a coverage gate" >&2; fail=1
  fi
  exit "$fail"
fi

FILES="ALL"
if [[ -n "${CI_BASE_SHA:-}" ]] && git cat-file -e "${CI_BASE_SHA}^{commit}" 2>/dev/null; then
  if FILES="$(git diff --name-only "${CI_BASE_SHA}...HEAD" 2>/dev/null)"; then
    :
  else
    echo "WARN: git diff against base failed; running every gate" >&2
    FILES="ALL"
  fi
else
  echo "WARN: base commit unavailable; running every gate" >&2
fi
[[ -z "$FILES" ]] && FILES="NONE"
if [[ "$FILES" != "ALL" ]] && grep -qE '^(cloudbuild-pr\.yaml|scripts/ci/pr-gates\.sh)$' <<<"$FILES"; then
  echo "CI config changed; running every gate" >&2
  FILES="ALL"
fi

compute_flags "$FILES"
echo "== changed-path flags =="
for f in CDK ROUTES AUTHZ ABAC FINANCE PDF ESLINT SERVICES SCRIPTS GSI AUTH_PY ENV_SCRIPTS NODE_ANY; do
  v="F_$f"; echo "$f=${!v}"
done
[[ "$MODE" == "plan" ]] && exit 0

if [[ "${PR_GATES_PY_ONLY:-0}" == 1 ]]; then
  if [[ "$F_AUTH_PY" == 1 ]]; then
    echo "== authorizer python =="
    python3 -m venv /tmp/authorizer-venv
    /tmp/authorizer-venv/bin/pip install --quiet -r server/lib/shared-infra/layers-tests/requirements.txt
    PYTHONDONTWRITEBYTECODE=1 /tmp/authorizer-venv/bin/python -B -m pytest -q -p no:cacheprovider server/lib/shared-infra/layers-tests
  else
    echo "authorizer paths unchanged; python gate skipped."
  fi
  exit 0
fi

echo "== fast guards (always) =="
bash scripts/lint/check-deploy-evidence-hygiene.sh --self-test
bash scripts/lint/check-deploy-evidence-hygiene.sh
bash scripts/lint/check-no-committed-endpoints.sh --self-test
bash scripts/lint/check-no-committed-endpoints.sh
bash scripts/lint/check-no-country-branch.sh --self-test
bash scripts/lint/check-no-country-branch.sh
bash scripts/lint/check-no-utc-today.sh --self-test
bash scripts/lint/check-no-utc-today.sh
bash scripts/ci/check-cloudbuild-substitutions.sh
python3 - <<'PY'
import json, pathlib, sys
bad = []
for p in pathlib.Path('.').rglob('package.json'):
    if 'node_modules' in p.parts:
        continue
    data = json.loads(p.read_text())
    for sec in ('dependencies', 'devDependencies'):
        z = (data.get(sec) or {}).get('zod')
        if z and z != '~3.24.4':
            bad.append(f"{p}: {sec}.zod = {z!r} (must be '~3.24.4')")
    if p.as_posix() == 'client/AdminWeb/package.json':
        for sec in ('dependencies', 'devDependencies'):
            for dep in (data.get(sec) or {}):
                if dep.startswith('@edforge/'):
                    bad.append(f"{p}: forbidden workspace dep {dep}")
if bad:
    print('\n'.join(bad), file=sys.stderr)
    sys.exit(1)
print('zod pin and AdminWeb isolation guards OK')
PY
if [[ "$F_ENV_SCRIPTS" == 1 ]]; then
  if ! command -v jq >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    echo "jq not in this image; installing it for the pull-dev-env self-test"
    apt-get update -qq >/dev/null && apt-get install -y -qq jq >/dev/null
  fi
  bash scripts/env/pull-dev-env.sh --self-test
  if command -v aws >/dev/null 2>&1; then
    bash scripts/operations/aws-monitor-check.sh --self-test
  else
    echo "WARN: aws CLI not in this image; aws-monitor-check self-test skipped (run it locally)" >&2
  fi
fi

if [[ "$F_NODE_ANY" != 1 ]]; then
  echo "No node-relevant paths changed; node gates skipped."
  exit 0
fi

echo "== install and build workspace packages (once) =="
npm ci --ignore-scripts --no-audit --no-fund
npm run build:shared-types
npm --workspace=packages/pdf-renderer run build

[[ "$F_CDK" == 1 ]] && { echo "== cdk typecheck =="; npm run typecheck:cdk; }
if [[ "$F_SERVICES" == 1 ]]; then
  echo "== service build (typecheck) =="
  for svc in identity academics finance; do
    (cd server/application && npx nest build "$svc")
  done
  echo "== import cycles per service entry point =="
  bash scripts/ci/check-import-cycles.sh
  echo "== Lambda boot specs (a DI failure fails here, not in single-service specs) =="
  (cd server/application && npx jest --ci microservices/identity/src/lambda.spec.ts microservices/academics/src/lambda.spec.ts microservices/finance/src/lambda.spec.ts)
fi

if [[ "$F_GSI" == 1 ]]; then
  echo "== GSI keys carry the tenant id (#1971) =="
  (cd server/application && npx jest --ci test/gsi-tenant-prefix.spec.ts test/gsi-reads-tenant-bound.spec.ts)
fi

if [[ "$F_ROUTES" == 1 ]]; then
  echo "== openapi, route drift, cdk construct specs =="
  npm run openapi:check
  npm run lint:routes
  npm run test:scripts -- scripts/openapi scripts/check-route-drift
  (cd server && npx jest lib/shared-infra lib/route-map.spec.ts lib/utilities lib/tenant-template --ci)
fi

if [[ "$F_AUTHZ" == 1 ]]; then
  echo "== authorization coverage =="
  TS_NODE_PROJECT=server/tsconfig.json npx ts-node scripts/audit/authz-coverage.ts --self-test
  npm run lint:authz
fi

[[ "$F_ESLINT" == 1 ]] && { echo "== eslint =="; npm run lint; }

if [[ "$F_PDF" == 1 ]]; then
  echo "== pdf-renderer =="
  (cd packages/pdf-renderer && npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.test.json && npx jest --config jest.config.cjs --ci)
fi

if [[ "$F_SERVICES" == 1 ]]; then
  JEST_SCOPE="$(jest_scope "$FILES")"
  if [[ "$JEST_SCOPE" != "ALL" ]]; then
    for f in $JEST_SCOPE; do
      # A deleted or renamed file has no import graph left: its dependents are unknown.
      [[ -f "server/application/$f" ]] || { echo "$f is gone from the tree; running the full suite"; JEST_SCOPE=ALL; break; }
    done
  fi
  if [[ "$JEST_SCOPE" == "ALL" ]]; then
    echo "== service Jest (full; includes ABAC and finance specs) =="
    JEST_PATHS=()
  else
    # Guard: the import graph must reach across services (identity role defaults -> academics matrix parity).
    related="$(cd server/application && npx jest --listTests --findRelatedTests microservices/identity/src/common/entities/role-assignment.entity.ts)"
    if ! grep -q 'academics/src/common/guards/permission-matrix.spec.ts' <<<"$related"; then
      echo "FAIL: jest --findRelatedTests no longer follows cross-service imports; run the full suite and fix the selection" >&2
      exit 1
    fi
    read -ra JEST_PATHS <<< "$JEST_SCOPE"
    mapfile -t JEST_ALWAYS < <(jest_always)
    echo "== service Jest (specs related to ${#JEST_PATHS[@]} changed files, plus ${#JEST_ALWAYS[@]} source-scanning specs) =="
    JEST_PATHS=(--findRelatedTests "${JEST_PATHS[@]}" "${JEST_ALWAYS[@]}")
  fi
  (cd server/application && NODE_OPTIONS=--max-old-space-size="${JEST_HEAP_MB:-6144}" npx jest --ci --maxWorkers="${JEST_WORKERS:-4}" "${JEST_PATHS[@]}")
else
  [[ "$F_ABAC" == 1 ]] && npm run test:abac -- --ci
  if [[ "$F_FINANCE" == 1 ]]; then
    (cd server && npx jest lib/finance-reconciliation --ci)
    npm run test:scripts -- scripts/operations/finance-
  fi
fi

if [[ "$F_SCRIPTS" == 1 ]]; then
  echo "== scripts Jest =="
  npm run test:scripts -- --ci
  echo "== CI failure report (python) =="
  python3 -I -m unittest discover -s scripts/ci -p 'test_failure_report.py'
fi

echo "All backend PR gates passed."
