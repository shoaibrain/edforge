#!/usr/bin/env bash
# Approve every staged @aibrains version, oldest version first.
# Usage: bash approve-staged.sh   (run on the Mac, logged in to npm)
set -euo pipefail
PKGS=("@aibrains/shared-types" "@aibrains/pdf-renderer")
# `npm stage` needs npm 11.21 or newer; an older local npm does not have it.
NPM11=(npx -y npm@11.21.3)
rows=""
for p in "${PKGS[@]}"; do
  json="$("${NPM11[@]}" stage list "$p" --json)"
  rows+="$(printf '%s' "$json" | node -e '
    const s = require("fs").readFileSync(0, "utf8").trim();
    const items = s ? JSON.parse(s) : [];
    const v = (x) => x.split(".").map(Number);
    items.sort((a, b) => { const A = v(a.version), B = v(b.version); return A[0]-B[0] || A[1]-B[1] || A[2]-B[2]; });
    for (const i of items) console.log([i.packageName, i.version, i.status || "", i.id].join(" "));
  ')"$'\n'
done
rows="$(printf '%s' "$rows" | sed '/^$/d')"
if [ -z "$rows" ]; then echo "Nothing staged."; exit 0; fi
echo "Staged versions:"; echo "$rows"; echo
read -r -p "Authenticator code (blank = let npm ask each time): " otp
while read -r -u 3 name ver status id; do
  echo "==> approving $name@$ver ($id)"
  if [ -n "$otp" ]; then "${NPM11[@]}" stage approve "$id" --otp "$otp"; else "${NPM11[@]}" stage approve "$id"; fi
done 3<<< "$rows"
echo; for p in "${PKGS[@]}"; do echo "$p on npm:"; npm view "$p" versions --json | tail -4; done
