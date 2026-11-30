ARG NODE_JS_ALPINE_IMAGE_REFERENCE=node:24.22.2-alpine
ARG PNPM_VERSION=12.16.1

FROM ${NODE_JS_ALPINE_IMAGE_REFERENCE}
ARG PNPM_VERSION

RUN apk add --no-cache ca-certificates docker-cli util-linux-misc
RUN npm install -g "pnpm@${PNPM_VERSION}"

WORKDIR /usr/src/agent-runner
COPY services/agent-runner/package.json ./
COPY services/agent-runner/pnpm-workspace.yaml ./
COPY packages/lixpi/constants ./packages/lixpi/constants
COPY packages/lixpi/debug-tools/ts ./packages/lixpi/debug-tools/ts
COPY packages/lixpi/nats-service ./packages/lixpi/nats-service
RUN pnpm install --prod && pnpm store prune

COPY services/agent-runner/src ./src
COPY services/agent-runner/entrypoint.sh ./entrypoint.sh

ENTRYPOINT ["/bin/sh", "/usr/src/agent-runner/entrypoint.sh"]

