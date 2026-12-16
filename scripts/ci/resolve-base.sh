#!/usr/bin/env bash
# Finds the commit a PR branched from and writes it to /workspace/.ci-base-sha, for
# scripts/ci/pr-gates.sh (changed paths) and the secret scan (the range to scan).
# Prints git's own diagnostics so an unresolved base shows up in the PR comment.
#   bash scripts/ci/resolve-base.sh <base branch>
# Exits 1 and writes an empty file when the base cannot be resolved.
set -uo pipefail

branch="${1:-main}"
out="${CI_BASE_FILE:-/workspace/.ci-base-sha}"

echo "shallow repository: $(git rev-parse --is-shallow-repository 2>&1)"
git remote -v | sed 's#//[^@/]*@#//***@#'
git fetch origin "$branch" 2>&1 || git fetch --unshallow origin "$branch" 2>&1
base="$(git merge-base "origin/$branch" HEAD 2>&1)"
echo "merge-base output: ${base:-none}"
if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
  base=""
fi
printf '%s\n' "$base" > "$out"
if [[ -z "$base" ]]; then
  echo "base sha: unresolved"
  exit 1
fi
echo "base sha: $base"
