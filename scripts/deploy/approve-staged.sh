#!/usr/bin/env bash
# Approve every waiting staged @aibrains version, oldest version first.
# Usage: bash scripts/deploy/approve-staged.sh   (on the Mac, logged in to npm)
set -euo pipefail
PKGS=("@aibrains/shared-types" "@aibrains/pdf-renderer")
# `npm stage` needs npm >= 11.15 on Node >= 22.14. npm comes from npx, so only Node matters.
NPM11=(npx -y npm@11.21.3)
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=14)?0:1)' \
  || { echo "Node $(node -v) is too old for npm stage. Install Node 22.14 or newer, then run this again." >&2; exit 1; }
rows=""
for p in "${PKGS[@]}"; do
  json="$("${NPM11[@]}" stage list "$p" --json)"
  rows+="$(printf '%s' "$json" | node -e '
    const s = require("fs").readFileSync(0, "utf8").trim();
    const items = s ? JSON.parse(s) : [];
    const v = (x) => x.split(".").map(Number);
    items.sort((a, b) => { const A = v(a.version), B = v(b.version); return A[0]-B[0] || A[1]-B[1] || A[2]-B[2]; });
    for (const i of items) {
      const st = String(i.status || "");
      if (st.toLowerCase() !== "staged") { console.error("skip " + i.packageName + "@" + i.version + " (status: " + (st || "none") + ")"); continue; }
      console.log([i.packageName, i.version, st, i.id].join(" "));
    }
  ')"$'\n'
done
rows="$(printf '%s' "$rows" | sed '/^$/d')"
if [ -z "$rows" ]; then echo "Nothing with status staged. (Anything skipped is listed above with its status.)"; exit 0; fi
echo "Waiting for approval:"; echo "$rows"; echo
echo "A code rolls over every 30 seconds. If an approval fails on it, run the script again: it continues with what is still staged."
read -rs -p "Authenticator code (blank = npm asks for each one): " otp; echo
while read -r -u 3 name ver status id; do
  echo "==> approving $name@$ver ($id)"
  if [ -n "$otp" ] && ! "${NPM11[@]}" stage approve "$id" --otp "$otp"; then
    echo "    code rejected; npm will ask for a new one"
    "${NPM11[@]}" stage approve "$id"
  elif [ -z "$otp" ]; then
    "${NPM11[@]}" stage approve "$id"
  fi
done 3<<< "$rows"
echo; for p in "${PKGS[@]}"; do echo "$p on npm:"; npm view "$p" versions --json | tail -4; done
