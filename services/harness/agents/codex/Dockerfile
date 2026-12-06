ARG AGENT_SANDBOX_BASE=lixpi/agent-sandbox-base:latest
FROM ${AGENT_SANDBOX_BASE}

USER root
ARG CODEX_CLI_VERSION=0.172.0
RUN npm install --global --no-audit --no-fund --cache /tmp/npm-cache "@openai/codex@${CODEX_CLI_VERSION}" && rm -rf /tmp/npm-cache && codex --version

WORKDIR /opt/agent-sandbox
COPY src/codex-account-app.ts src/
COPY src/codex-environment.ts src/
COPY --from=native-environments /check-health.ts /process-group.ts /run-as.ts /supervisor.ts /opt/lixpi/src/native-environments/

USER 10001:10001
ENTRYPOINT ["/usr/local/bin/codex"]
CMD []
