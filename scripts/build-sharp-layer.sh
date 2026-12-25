#!/usr/bin/env bash
#
# Build the `sharp` Lambda layer for the finance function (cost-redesign C1.4).
#
#   scripts/build-sharp-layer.sh
#
# Output: server/application/dist-lambda/layers/sharp/nodejs/node_modules/sharp
#
# `sharp` is native; esbuild cannot bundle it and the version installed on a
# Mac carries darwin binaries. The layer is installed for the Lambda platform
# (linux x64, glibc) from its own exact pin and lockfile in scripts/layers/sharp,
# so builds on different machines produce the same files. Finance's
# PdfLogoOptimizerService fails open (original logo URL) when the module is
# missing, so a broken layer degrades logos rather than PDFs — but the layer
# must exist for parity with ECS.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$REPO_ROOT/server/application"
LAYER_SRC="$REPO_ROOT/scripts/layers/sharp"
OUT="$APP/dist-lambda/layers/sharp/nodejs"

PINNED="$(node -p 'require(process.argv[1]).dependencies.sharp' "$LAYER_SRC/package.json")"
APP_RANGE="$(node -p 'require(process.argv[1]).dependencies.sharp' "$APP/package.json")"
[[ "$PINNED" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "FATAL: scripts/layers/sharp pins sharp to '$PINNED', not an exact version" >&2; exit 2; }
(cd "$REPO_ROOT" && node -e 'process.exit(require("semver").satisfies(process.argv[1], process.argv[2]) ? 0 : 1)' "$PINNED" "$APP_RANGE") \
  || { echo "FATAL: layer sharp@$PINNED does not satisfy server/application's sharp range '$APP_RANGE'" >&2; exit 2; }

rm -rf "$OUT" && mkdir -p "$OUT"
cp "$LAYER_SRC/package.json" "$LAYER_SRC/package-lock.json" "$OUT/"
cd "$OUT"
echo "==> installing locked sharp@$PINNED for linux/x64 (glibc) into $OUT"
npm ci --no-audit --no-fund --ignore-scripts --os=linux --cpu=x64 --libc=glibc >/dev/null

# npm does not record `libc` in lockfiles, so `npm ci` also installs the musl
# builds; the Lambda runtime is glibc. It also installs the WebAssembly fallback
# (and its runtime), which linux/x64 never loads. npm's hidden lockfile differs
# between npm versions and is not read at runtime. Remove all so the layer is
# reproducible.
rm -rf node_modules/@img/sharp-linuxmusl-* node_modules/@img/sharp-libvips-linuxmusl-* \
  node_modules/@img/sharp-wasm32 node_modules/@emnapi node_modules/.package-lock.json

IMG="$(cd node_modules/@img && printf '%s\n' * | sort | paste -sd' ' -)"
# `colour` is sharp's own JavaScript dependency; the other two are the linux/x64 binaries.
[[ "$IMG" == "colour sharp-libvips-linux-x64 sharp-linux-x64" ]] || { echo "FAIL: unexpected @img packages: $IMG" >&2; exit 1; }
INSTALLED="$(node -p 'require("./node_modules/sharp/package.json").version')"
[[ "$INSTALLED" == "$PINNED" ]] || { echo "FAIL: installed sharp@$INSTALLED, expected $PINNED" >&2; exit 1; }
echo "==> ok: sharp@$INSTALLED, $IMG"
rm -f package.json package-lock.json
du -sh "$OUT" | cut -f1 | xargs echo "==> layer size:"
