ARG CLAUDE_WORKLOAD_BASE=lixpi/claude-code-interactive:latest
FROM ${CLAUDE_WORKLOAD_BASE}

USER root
ARG CODEX_CLI_VERSION=0.172.0
RUN npm install --global --no-audit --no-fund @openai/codex@${CODEX_CLI_VERSION} && codex --version
RUN apk add --no-cache ttyd=1.7.7-r0 tmux=3.7c-r0 && install -d -m 0700 /run/lixpi-claude && install -d -m 0711 /var/lib/lixpi-interactive && install -d -m 0700 /var/lib/lixpi-claude-profile

WORKDIR /opt/agent-sandbox
COPY package.json ./
COPY scripts/build-terminal-page.ts scripts/
RUN node scripts/build-terminal-page.ts
COPY src/ src/
COPY config/tmux.conf config/
COPY --chmod=0555 scripts/start-claude-code.sh scripts/
ENTRYPOINT ["node", "/opt/agent-sandbox/src/index.ts"]
CMD []
