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
FROM public.ecr.aws/docker/library/node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends clamav clamav-freshclam ca-certificates \
 && rm -rf /var/lib/apt/lists/* /var/lib/clamav/*
WORKDIR /var/task
COPY --from=build /out/index.js ./index.js
COPY --from=build /out/node_modules ./node_modules
ENTRYPOINT ["node", "/var/task/index.js"]
CMD ["index.handler"]
