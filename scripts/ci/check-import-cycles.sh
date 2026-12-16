#!/usr/bin/env bash
# Fails when a service entry point has a runtime import cycle that is not in
# scripts/ci/import-cycles-allowlist.txt. Type-only imports are ignored
# (server/application/.madgerc). A cycle between two classes is the cause of
# "Nest can't resolve dependencies ... index [N]" at boot (identity, 2026-12-16).
# Allowlisted cycles are the ones already bridged with forwardRef().
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# madge 8.0.0 and typescript 5.9.3 live in scripts/ci/tools with their own
# lockfile, so they cannot move the monorepo's pinned versions.
(cd "$ROOT/scripts/ci/tools" && npm ci --ignore-scripts --no-audit --no-fund --silent)
MADGE="$ROOT/scripts/ci/tools/node_modules/.bin/madge"
cd "$ROOT/server/application"

ALLOW="$ROOT/scripts/ci/import-cycles-allowlist.txt"
fail=0
for svc in identity academics finance; do
  out="$("$MADGE" --circular --json --extensions ts --ts-config tsconfig.json \
    --exclude '\.spec\.ts$|/test/' "microservices/$svc/src/main.ts" || true)"
  cycles="$(printf '%s' "$out" | node -e '
    const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
    for (const cy of c) {
      const i = cy.indexOf([...cy].sort()[0]);
      console.log(cy.slice(i).concat(cy.slice(0, i)).join(" > "));
    }' | sort)"
  while IFS= read -r cy; do
    [[ -z "$cy" ]] && continue
    if ! grep -qxF "$svc: $cy" "$ALLOW"; then
      echo "NEW import cycle in $svc: $cy" >&2
      fail=1
    fi
  done <<< "$cycles"
  echo "$svc: $(printf '%s\n' "$cycles" | grep -c . || true) cycle(s), all allowlisted unless reported above"
done
exit "$fail"
