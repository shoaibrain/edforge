# Build stage: bundle the handler (esbuild) so the runtime image needs no node_modules.
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY handler.ts scan-core.ts ./
RUN npm install --no-save --no-audit --no-fund esbuild@0.25.0 @aws-sdk/client-s3@3 \
 && npx esbuild handler.ts --bundle --platform=node --target=node22 --format=cjs --outfile=/out/index.js

# Runtime: Debian's packaged ClamAV plus the Lambda runtime interface client.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends clamav clamav-freshclam ca-certificates \
 && rm -rf /var/lib/apt/lists/* /var/lib/clamav/*
WORKDIR /var/task
RUN npm install --no-audit --no-fund aws-lambda-ric@3
COPY --from=build /out/index.js ./index.js
ENTRYPOINT ["/usr/local/bin/npx", "aws-lambda-ric"]
CMD ["index.handler"]
