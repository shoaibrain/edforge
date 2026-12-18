#!/usr/bin/env bash
# CDK_DOCKER wrapper for Floci synths: drops --platform so arm64 asset builds
# (SBT's Python functions) run on an x86 host without qemu. Floci runs every
# function on the host architecture, so the bundle matches what executes.
args=(); skip=0
for a in "$@"; do
  if [[ $skip == 1 ]]; then skip=0; continue; fi
  case "$a" in --platform) skip=1; continue ;; --platform=*) continue ;; esac
  args+=("$a")
done
exec docker "${args[@]}"
