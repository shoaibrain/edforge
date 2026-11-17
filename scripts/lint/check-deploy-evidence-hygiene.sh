#!/usr/bin/env bash
#
# check-deploy-evidence-hygiene.sh
#
# Raw deploy evidence often contains operator-specific identifiers: account IDs,
# ARNs, tenant UUIDs, JWT-derived claims, presigned URLs, emails, hostnames, and
# smoke-test payloads. Keep raw evidence local/private; track only the sanitized
# docs/deploys/INDEX.md policy and curated summaries if this allowlist is
# intentionally expanded in a future PR.

#
# It also reads the CONTENT of the tracked evidence and reports
# (docs/deploys/INDEX.md, docs/operations/*report*.md, the finance accountant
# review and go-live checklist) and fails on anything that identifies a tenant,
# a person or an environment: UUIDs, ARNs, 12-digit account ids, emails, JWTs
# (eyJ…) and AWS hostnames. Perl, not grep -P, so it runs on macOS too.
#
#   bash scripts/lint/check-deploy-evidence-hygiene.sh              # check the repo
#   bash scripts/lint/check-deploy-evidence-hygiene.sh --self-test  # prove the scan bites

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Prints file:line: <kind> for every identifier found; exit 1 if any.
scan_content() {
  perl -ne '
    BEGIN { $bad = 0 }
    my @kinds = (
      [ "a UUID",        qr/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i ],
      [ "an ARN",        qr/arn:aws/i ],
      [ "an account id", qr/(?<![0-9])[0-9]{12}(?![0-9])/ ],
      [ "an email",      qr/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/ ],
      [ "a JWT",         qr/eyJ[A-Za-z0-9_-]{10,}/ ],
      [ "an AWS host",   qr/amazonaws\.com/i ],
    );
    for my $k (@kinds) {
      if ($_ =~ $k->[1]) { print "$ARGV:$.: $k->[0]\n"; $bad = 1 }
    }
    close ARGV if eof;
    END { exit $bad }
  ' "$@"
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  printf '%s\n' 'tenant 12345678-1234-4234-8234-123456789012' > "$tmp/uuid.md"
  printf '%s\n' 'role arn:aws:iam::x:role/y' > "$tmp/arn.md"
  printf '%s\n' 'account 123456789012 in the log' > "$tmp/account.md"
  printf '%s\n' 'mail ops@example.com' > "$tmp/email.md"
  printf '%s\n' 'token eyJhbGciOiJIUzI1NiJ9.x' > "$tmp/jwt.md"
  printf '%s\n' 'host dynamodb.ap-south-1.amazonaws.com' > "$tmp/host.md"
  printf '%s\n' 'PR #862, 3242 tests, NPR 5,200.00, 2026-11-14, sha 2d082c59' > "$tmp/clean.md"
  failed=0
  for f in uuid arn account email jwt host; do
    if scan_content "$tmp/$f.md" > /dev/null; then echo "self-test: $f.md was not flagged" >&2; failed=1; fi
  done
  if ! scan_content "$tmp/clean.md" > /dev/null; then echo "self-test: clean.md was flagged" >&2; failed=1; fi
  [[ "$failed" -eq 0 ]] && echo "self-test: ok"
  exit "$failed"
fi

allowed_path() {
  case "$1" in
    docs/deploys/INDEX.md) return 0 ;;
    *) return 1 ;;
  esac
}

fail=0

while IFS= read -r path; do
  if ! allowed_path "$path"; then
    echo "ERROR: tracked deploy evidence is not allowed: $path" >&2
    fail=1
  fi
done < <(git -C "$REPO_ROOT" ls-files 'docs/deploys/*')

if git -C "$REPO_ROOT" ls-files 'docs/deploys/*' | grep -Eq '\.(log|csv)$'; then
  echo "ERROR: raw .log/.csv deploy evidence is tracked under docs/deploys." >&2
  fail=1
fi

content_files=()
while IFS= read -r path; do
  content_files+=("$REPO_ROOT/$path")
done < <(git -C "$REPO_ROOT" ls-files 'docs/deploys/INDEX.md' 'docs/operations/*report*.md' \
  'docs/operations/finance-accountant-review.md' 'docs/operations/finance-go-live-checklist.md' \
  'scripts/cleanup-orphans/README.md')

if [[ "${#content_files[@]}" -gt 0 ]]; then
  if ! hits="$(scan_content "${content_files[@]}")"; then
    echo "ERROR: tracked deploy evidence or reports carry identifiers:" >&2
    echo "${hits//$REPO_ROOT\//}" >&2
    fail=1
  fi
fi

if [[ "$fail" -ne 0 ]]; then
  cat >&2 <<'EOF'

Raw deploy logs and CSVs must stay outside tracked source. Use a private/local
path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, then add only a
sanitized summary to docs/deploys/INDEX.md.
EOF
fi

exit "$fail"
