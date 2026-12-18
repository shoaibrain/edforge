# Mirrors on public ECR avoid Docker Hub pull limits in CodeBuild.
# Build stage: bundle the handler and its Runtime API loop (esbuild) so the runtime image needs no node_modules.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS build
WORKDIR /src
COPY handler.ts scan-core.ts process.ts process-core.ts runtime.ts ./
# sharp is native: it stays outside the bundle and ships as installed (linux-x64 glibc, the same
# exact pin as the finance layer in scripts/layers/sharp). @aws-sdk/client-s3 must be new enough for
# PutObject If-Match (conditional writes).
RUN npm install --no-save --no-audit --no-fund esbuild@0.25.0 @aws-sdk/client-s3@3 \
 && mkdir -p /out/node_modules && cd /out && npm install --no-save --no-audit --no-fund --omit=dev --os=linux --cpu=x64 --libc=glibc sharp@0.33.5 \
 && cd /src && npx esbuild runtime.ts --bundle --platform=node --target=node22 --format=cjs --external:sharp --outfile=/out/index.js

# Runtime: Debian's packaged ClamAV. Lambda runs the bundle, which speaks the Runtime API itself.
# The ClamAV packages are pinned (a drifted build once shipped a clamscan that refused the stored
# definitions on every scan). clamav and clamav-freshclam share one exact Debian version; a version
# the archive no longer carries fails the build, so the image never moves without a commit.
ARG CLAMAV_VERSION=PENDING
RUN test "$CLAMAV_VERSION" != PENDING || { echo "CLAMAV_VERSION is not pinned yet" >&2; exit 1; } \
 && apt-get update \
 && apt-get install -y --no-install-recommends "clamav=$CLAMAV_VERSION" "clamav-freshclam=$CLAMAV_VERSION" ca-certificates \
 && rm -rf /var/lib/apt/lists/* /var/lib/clamav/*
# Build-time self-check: the binaries run, and a definitions set fetched the way the refresh function
# does (freshclam into a scratch directory) loads, verifies and detects the EICAR test string.
# The scratch directory and the test file are removed afterwards.
RUN clamscan --version && freshclam --version \
 && mkdir -p /tmp/selfcheck \
 && printf 'DatabaseDirectory /tmp/selfcheck\nDatabaseMirror database.clamav.net\nMaxAttempts 3\nScriptedUpdates yes\n' > /tmp/selfcheck.conf \
 && freshclam --config-file=/tmp/selfcheck.conf --stdout \
 && printf '%s%s' 'X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR' '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' > /tmp/selfcheck.txt \
 && { clamscan --database /tmp/selfcheck --no-summary /tmp/selfcheck.txt > /tmp/selfcheck.out 2>&1; code=$?; cat /tmp/selfcheck.out; \
      test "$code" = 1 && grep -q 'Eicar' /tmp/selfcheck.out || { echo "clamscan self-check failed (exit $code)" >&2; exit 1; }; } \
 && rm -rf /tmp/selfcheck /tmp/selfcheck.conf /tmp/selfcheck.txt /tmp/selfcheck.out
WORKDIR /var/task
COPY --from=build /out/index.js ./index.js
COPY --from=build /out/node_modules ./node_modules
ENTRYPOINT ["node", "/var/task/index.js"]
CMD ["index.handler"]
