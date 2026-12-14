#!/usr/bin/env bash
#
# check-no-utc-today.sh — #1793 (metric-definition epic #1797: one "school today")
#
# The server's "today" must be the school's day in the tenant timezone
# (`localIsoDate(timeZone)` from @app/common-utils), never the UTC date: Nepal is
# UTC+5:45, so from 00:00 to 05:45 the UTC date is still yesterday.
#
# Flagged (server/application/{microservices/**/src,libs}/**, non-spec):
#   new Date().toISOString().slice(0, 10) | .substring(0, 10) | .split('T')[0]
#
# Escape hatches:
#   - per-line: `// allow-utc-today: <reason>` on the line.
#   - baseline: scripts/lint/no-utc-today-baseline.txt lists `<count> <path>` for
#     sites that predate the rule. A file may not gain sites; fix one and lower
#     its count (the check fails while a count is higher than needed).
#
# Usage: scripts/lint/check-no-utc-today.sh [--self-test]
# Exit codes: 0 clean · 1 violation · 2 usage error.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASELINE="$REPO_ROOT/scripts/lint/no-utc-today-baseline.txt"
REGEX="new Date\(\)\.toISOString\(\)(\.slice\(0, ?10\)|\.substring\(0, ?10\)|\.split\(['\"]T['\"]\)\[0\])"

scan() {
  # prints "<path>" once per offending line, relative to the repo root
  local root="$1"
  (cd "$root" && grep -rEn --include='*.ts' "$REGEX" server/application/microservices server/application/libs 2>/dev/null \
    | grep -v -E '\.(spec|test)\.ts:|/node_modules/|/__tests__/' \
    | grep -v 'allow-utc-today:' \
    | cut -d: -f1) || true
}

check() {
  local root="$1" baseline="$2" status=0
  declare -A allowed=()
  if [[ -f "$baseline" ]]; then
    while read -r count path; do
      [[ -z "${count:-}" || "$count" == \#* ]] && continue
      allowed["$path"]="$count"
    done < "$baseline"
  fi
  declare -A found=()
  while read -r path; do
    [[ -z "$path" ]] && continue
    found["$path"]=$(( ${found["$path"]:-0} + 1 ))
  done < <(scan "$root")
  for path in "${!found[@]}"; do
    local n="${found[$path]}" max="${allowed[$path]:-0}"
    if (( n > max )); then
      echo "UTC today: $path has $n site(s), baseline allows $max. Use localIsoDate(<tenant timezone>) or mark the line // allow-utc-today: <reason>." >&2
      status=1
    fi
  done
  for path in "${!allowed[@]}"; do
    local n="${found[$path]:-0}" max="${allowed[$path]}"
    if (( n < max )); then
      echo "UTC today: $path now has $n site(s); lower its baseline from $max to $n in $(basename "$baseline")." >&2
      status=1
    fi
  done
  return $status
}

self_test() {
  local tmp; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/server/application/microservices/x/src"
  local f="$tmp/server/application/microservices/x/src/a.ts"
  printf "const today = localIsoDate(tz);\n" > "$f"
  check "$tmp" /dev/null || { echo "self-test: clean file flagged" >&2; return 1; }
  printf "const t = new Date().toISOString().slice(0, 10);\n" >> "$f"
  if check "$tmp" /dev/null 2>/dev/null; then echo "self-test: slice not flagged" >&2; return 1; fi
  printf "const t = new Date().toISOString().slice(0, 10); // allow-utc-today: test\n" > "$f"
  check "$tmp" /dev/null || { echo "self-test: allow marker ignored" >&2; return 1; }
  printf "const t = new Date().toISOString().split('T')[0];\n" > "$f"
  echo "1 server/application/microservices/x/src/a.ts" > "$tmp/base.txt"
  check "$tmp" "$tmp/base.txt" || { echo "self-test: baseline not honoured" >&2; return 1; }
  echo "2 server/application/microservices/x/src/a.ts" > "$tmp/base.txt"
  if check "$tmp" "$tmp/base.txt" 2>/dev/null; then echo "self-test: stale baseline not flagged" >&2; return 1; fi
  echo "self-test: ok"
}

case "${1:-}" in
  --self-test) self_test ;;
  "") check "$REPO_ROOT" "$BASELINE" && echo "no new UTC today" ;;
  *) echo "usage: $0 [--self-test]" >&2; exit 2 ;;
esac
