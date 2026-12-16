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
# A trigger checkout is a shallow single-branch clone, so its fetch refspec covers only the
# PR branch: a plain `git fetch origin main` fills FETCH_HEAD and never creates origin/main.
# Name the destination ref, and unshallow so the merge-base can be found.
refspec="+refs/heads/$branch:refs/remotes/origin/$branch"
if ! git remote get-url origin >/dev/null 2>&1 && [[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  git remote add origin "https://github.com/$REPO.git"
  echo "no origin remote; added https://github.com/$REPO.git"
fi
fetch_history() {
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
    # Unshallow the PR branch itself (the clone's own refspec), else its parent link stays cut.
    git "$@" fetch --no-tags --unshallow origin 2>&1 || return 1
  fi
  git "$@" fetch --no-tags origin "$refspec" 2>&1
}
if ! fetch_history; then
  # The trigger's clone credentials are not kept, so a private repository refuses this fetch.
  # Retry with a one-hour read-only token from the CI GitHub App (needs Contents: Read).
  tok_file="$(mktemp)"
  if command -v python3 >/dev/null 2>&1 && python3 -I scripts/ci/failure_report.py --write-token "$tok_file" contents:read; then
    auth="$(printf 'x-access-token:%s' "$(cat "$tok_file")" | base64 | tr -d '\n')"
    fetch_history -c "http.https://github.com/.extraheader=Authorization: Basic $auth" || echo "authenticated fetch failed"
    unset auth
  fi
  rm -f "$tok_file"
fi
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
