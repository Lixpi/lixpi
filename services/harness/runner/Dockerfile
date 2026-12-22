ARG NODE_JS_ALPINE_IMAGE_REFERENCE=node:24.22.2-alpine
ARG PNPM_VERSION=12.16.1

FROM ${NODE_JS_ALPINE_IMAGE_REFERENCE}
ARG PNPM_VERSION

RUN apk add --no-cache ca-certificates docker-cli util-linux-misc
RUN npm install -g "pnpm@${PNPM_VERSION}"

WORKDIR /usr/src/agent-runner
COPY services/harness/runner/package.json ./
COPY services/harness/runner/pnpm-workspace.yaml ./
COPY services/harness/agents/lixpi ./services/harness/agents/lixpi
COPY services/harness/agents/claude-code/package.json ./services/harness/agents/claude-code/package.json
COPY services/harness/agents/claude-code/adapter ./services/harness/agents/claude-code/adapter
COPY services/harness/agents/codex/package.json ./services/harness/agents/codex/package.json
COPY services/harness/agents/codex/adapter ./services/harness/agents/codex/adapter
COPY packages/lixpi/capability-system ./packages/lixpi/capability-system
COPY packages/lixpi/usage-reporter ./packages/lixpi/usage-reporter
COPY packages/lixpi/prosemirror ./packages/lixpi/prosemirror
COPY packages/lixpi/prosemirror-themes ./packages/lixpi/prosemirror-themes
COPY packages/lixpi/themes ./packages/lixpi/themes
COPY packages/lixpi/ui-kit ./packages/lixpi/ui-kit
COPY packages/lixpi/ui-primitives ./packages/lixpi/ui-primitives
COPY packages/lixpi/svg-primitives ./packages/lixpi/svg-primitives
COPY packages/lixpi/svg-shapes-library/package.json ./packages/lixpi/svg-shapes-library/package.json
COPY packages/lixpi/svg-shapes-library/src ./packages/lixpi/svg-shapes-library/src
COPY packages/lixpi/test-utils ./packages/lixpi/test-utils
COPY packages/lixpi/constants ./packages/lixpi/constants
COPY packages/lixpi/debug-tools/ts ./packages/lixpi/debug-tools/ts
COPY packages/lixpi/nats-service ./packages/lixpi/nats-service
RUN pnpm install --prod && pnpm store prune

COPY services/harness/runner/src ./src
COPY services/harness/runner/entrypoint.sh ./entrypoint.sh

ENTRYPOINT ["/bin/sh", "/usr/src/agent-runner/entrypoint.sh"]

