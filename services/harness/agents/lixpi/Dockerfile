ARG AGENT_SANDBOX_BASE=lixpi/agent-sandbox-base:latest
ARG PNPM_VERSION=12.16.1

# The Lixpi agent environment: graph and input invocations with no broker,
# provider or engine credentials. Build it from the repository root.
FROM ${AGENT_SANDBOX_BASE} AS install
USER root
ARG PNPM_VERSION

RUN npm install -g "pnpm@${PNPM_VERSION}"

WORKDIR /opt/lixpi-agent
COPY <<'EOF' pnpm-workspace.yaml
packages:
  - "packages/lixpi/capability-system"
  - "packages/lixpi/usage-reporter"
  - "packages/lixpi/prosemirror"
  - "packages/lixpi/prosemirror-themes"
  - "packages/lixpi/themes"
  - "packages/lixpi/ui-kit"
  - "packages/lixpi/ui-primitives"
  - "packages/lixpi/svg-primitives"
  - "packages/lixpi/svg-shapes-library"
  - "packages/lixpi/test-utils"
  - "packages/lixpi/constants/ts"
  - "packages/lixpi/debug-tools/ts"

allowBuilds:
  "@google/genai": true
  "@parcel/watcher": false
  protobufjs: true
  sharp: true

overrides:
  prosemirror-model: 1.25.12
  prosemirror-state: 1.4.4
  prosemirror-transform: 1.12.4
  prosemirror-view: 1.42.8
EOF
COPY services/harness/agents/lixpi/package.json ./package.json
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
RUN pnpm install --prod && pnpm store prune
COPY services/harness/agents/lixpi/src ./src

FROM ${AGENT_SANDBOX_BASE}
USER root

# The runtime image has no package manager. The control directory is the
# mount point for the private volume shared only with the runner.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack && install -d -m 0770 -o 10001 -g 0 /run/lixpi-agent-environment
COPY --from=install /opt/lixpi-agent /opt/lixpi-agent

ENV HOME=/tmp
ENV LIXPI_AGENT_ENVIRONMENT_SOCKET=/run/lixpi-agent-environment/agent.sock

USER 10001:0
WORKDIR /opt/lixpi-agent

HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 CMD ["node", "--experimental-transform-types", "--input-type=module", "-e", "import { openAgentEnvironment } from './src/environment/client.ts'; await openAgentEnvironment(process.env.LIXPI_AGENT_ENVIRONMENT_SOCKET, AbortSignal.timeout(1200)).ready"]

ENTRYPOINT ["node", "--experimental-transform-types", "src/environment/entrypoint.ts"]
CMD []
