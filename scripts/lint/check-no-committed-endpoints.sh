#!/usr/bin/env bash
#
# check-no-committed-endpoints.sh
#
# The repo is meant to be public, so a tracked file must not name a real API
# Gateway host or a real tenant, school or user id. Two checks over every
# tracked text file:
#   1. an API Gateway invoke host (<10 chars>.execute-api.<region>.amazonaws.com).
#      Write <api-id>.execute-api... in docs and example.execute-api... in code.
#   2. a personal mailbox (gmail, yahoo, outlook, hotmail or icloud address). Use operator@example.test.
#   3. a UUID whose lowercase SHA-256 is listed in scripts/lint/no-committed-ids.sha256.
#      The list holds hashes, never the ids, so the list itself leaks nothing.
#      Add the hash of any real id that must never come back:
#        printf '%s' '<uuid>' | tr A-F a-f | shasum -a 256
#
#   bash scripts/lint/check-no-committed-endpoints.sh              # check the repo
#   bash scripts/lint/check-no-committed-endpoints.sh --self-test  # prove the scan bites
#
# Perl, not grep -P, so it runs on macOS too.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IDS_FILE="${NO_COMMITTED_IDS_FILE:-$REPO_ROOT/scripts/lint/no-committed-ids.sha256}"

# The hash list must exist and hold at least one hash, or the id check would pass for nothing.
require_ids_file() {
  if ! grep -Eq '^[0-9a-f]{64}$' "$IDS_FILE" 2>/dev/null; then
    echo "ERROR: $IDS_FILE is missing or holds no SHA-256 hashes, so the id check cannot run." >&2
    return 1
  fi
}

# Prints file:line: <kind> for every hit; exit 1 if any.
scan_content() {
  IDS_FILE="$IDS_FILE" perl -MDigest::SHA=sha256_hex -ne '
    BEGIN {
      $bad = 0;
      if (open(my $fh, "<", $ENV{IDS_FILE})) {
        while (<$fh>) { s/\s.*//s; $banned{$_} = 1 if /^[0-9a-f]{64}$/ }
        close $fh;
      }
    }
    if (/[A-Za-z0-9._%+-]+\@(?:gmail|yahoo|outlook|hotmail|icloud)\.[a-z]{2,}/i) { print "$ARGV:$.: a personal mailbox\n"; $bad = 1 }
    if (/\b[a-z0-9]{10}\.execute-api\.[a-z0-9-]+\.amazonaws\.com/) { print "$ARGV:$.: a committed API Gateway host\n"; $bad = 1 }
    while (/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g) {
      if ($banned{ sha256_hex(lc $1) }) { print "$ARGV:$.: a real tenant, school or user id\n"; $bad = 1 }
    }
    close ARGV if eof;
    END { exit $bad }
  ' "$@"
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  id='9f8e7d6c-5b4a-4321-8abc-0123456789ab'
  printf '%s' "$id" | tr A-F a-f | perl -MDigest::SHA=sha256_hex -ne 'print sha256_hex($_), "\n"' > "$tmp/ids.sha256"
  export IDS_FILE="$tmp/ids.sha256"
  printf '%s\n' 'API=https://abcde12345.execute-api.ap-south-1.amazonaws.com/prod' > "$tmp/host.md"
  printf 'owner %s@%s\n' 'no-reply-sample' 'gmail.com' > "$tmp/mail.md"
  printf '%s\n' "tenant $id" > "$tmp/id.md"
  printf '%s\n' "tenant $(printf '%s' "$id" | tr a-f A-F)" > "$tmp/id-upper.md"
  printf '%s\n' 'API=https://<api-id>.execute-api.<region>.amazonaws.com and https://example.execute-api.ap-south-1.amazonaws.com' > "$tmp/clean-host.md"
  printf '%s\n' 'fixture 11111111-1111-4111-8111-000000000001' > "$tmp/clean-id.md"
  failed=0
  for f in host mail id id-upper; do
    if scan_content "$tmp/$f.md" > /dev/null; then echo "self-test: $f.md was not flagged" >&2; failed=1; fi
  done
  for f in clean-host clean-id; do
    if ! scan_content "$tmp/$f.md" > /dev/null; then echo "self-test: $f.md was flagged" >&2; failed=1; fi
  done
  if IDS_FILE="$tmp/missing.sha256" require_ids_file 2>/dev/null; then echo "self-test: a missing hash file was accepted" >&2; failed=1; fi
  : > "$tmp/empty.sha256"
  if IDS_FILE="$tmp/empty.sha256" require_ids_file 2>/dev/null; then echo "self-test: an empty hash file was accepted" >&2; failed=1; fi
  if ! IDS_FILE="$tmp/ids.sha256" require_ids_file; then echo "self-test: a valid hash file was refused" >&2; failed=1; fi
  [[ "$failed" -eq 0 ]] && echo "self-test: ok"
  exit "$failed"
fi

require_ids_file || exit 1

files=()
while IFS= read -r -d '' f; do
  case "$f" in
    scripts/lint/check-no-committed-endpoints.sh|scripts/lint/no-committed-ids.sha256) continue ;;
    *.png|*.jpg|*.jpeg|*.gif|*.ico|*.pdf|*.zip|*.woff|*.woff2|*.ttf|*.xlsx|*.lock|package-lock.json) continue ;;
  esac
  [[ -f "$REPO_ROOT/$f" ]] && files+=("$REPO_ROOT/$f")
done < <(git -C "$REPO_ROOT" ls-files -z)

if scan_content "${files[@]}" | sed "s#^$REPO_ROOT/##"; [[ ${PIPESTATUS[0]} -eq 0 ]]; then
  echo "no committed API hosts, personal mailboxes or banned ids"
else
  echo "ERROR: remove the values above (use <api-id> / <tenant-id> placeholders in docs, environment variables in scripts)." >&2
  exit 1
fi
