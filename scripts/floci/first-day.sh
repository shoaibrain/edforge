#!/usr/bin/env bash
# A new customer's first day against Floci: registration, the admin's invite
# and first sign-in, first school, academic year, student, enrollment, first
# bill. Run after up.sh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"
cd "$HERE/../.."
exec npx tsx "$HERE/first-day.ts"
