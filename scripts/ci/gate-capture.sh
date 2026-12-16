#!/usr/bin/env bash
# Runs one CI gate, keeps its log and exit code for scripts/ci/failure_report.py, and
# always exits 0, so the report step still runs after a failing gate.
#   bash scripts/ci/gate-capture.sh <gate id> -- <command> [args...]
# Output goes to the build log as usual and to $CI_CAPTURE_DIR/<id>.log (default /workspace/ci).
set -uo pipefail

id="${1:-}"
shift || true
[[ "${1:-}" == "--" ]] && shift
if [[ ! "$id" =~ ^[a-z0-9-]{1,40}$ || $# -eq 0 ]]; then
  echo "usage: gate-capture.sh <gate-id> -- <command> [args...]" >&2
  exit 2
fi

dir="${CI_CAPTURE_DIR:-/workspace/ci}"
mkdir -p "$dir"
start=$SECONDS
"$@" 2>&1 | tee "$dir/$id.log"
rc=${PIPESTATUS[0]}
echo "gate $id finished in $((SECONDS - start))s (exit $rc)" | tee -a "$dir/$id.log"
echo "$rc" > "$dir/$id.rc"
exit 0
