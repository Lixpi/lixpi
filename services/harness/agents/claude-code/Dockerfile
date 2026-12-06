ARG AGENT_SANDBOX_BASE=lixpi/agent-sandbox-base:latest
FROM ${AGENT_SANDBOX_BASE}

USER root
ARG CLAUDE_CODE_APK_VERSION=2.1.323-r1
RUN wget -q -O /etc/apk/keys/claude-code.rsa.pub https://downloads.claude.ai/keys/claude-code.rsa.pub && printf '%s  %s\n' 395759c1f7449ef4cdef305a42e820f3c766d6090d142634ebdb049f113168b6 /etc/apk/keys/claude-code.rsa.pub | sha256sum -c - && apk add --no-cache --repository https://downloads.claude.ai/claude-code/apk/stable "claude-code=${CLAUDE_CODE_APK_VERSION}" && test -x /usr/bin/claude
RUN apk add --no-cache ttyd=1.7.7-r0 tmux=3.7c-r0 && install -d -m 0700 -o 10001 -g 10001 /home/claude && install -d -m 0700 /run/lixpi-claude && install -d -m 0711 /var/lib/lixpi-interactive && install -d -m 0700 /var/lib/lixpi-claude-profile

ENV HOME=/home/claude
ENV CLAUDE_CONFIG_DIR=/home/claude/.claude
ENV DISABLE_UPDATES=1
ENV CLAUDE_CODE_SKIP_PROMPT_HISTORY=1
ENV CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING=1

WORKDIR /opt/agent-sandbox
COPY package.json ./
COPY scripts/build-terminal-page.ts scripts/
RUN node scripts/build-terminal-page.ts
COPY src/ src/
COPY --from=native-environments /check-health.ts /process-group.ts /run-as.ts /supervisor.ts /opt/lixpi/src/native-environments/
COPY config/tmux.conf config/
COPY --chmod=0555 scripts/start-claude-code.sh scripts/

# The terminal supervisor starts as root and drops to the account UID. The runner sets the user for every other process.
ENTRYPOINT ["node", "/opt/agent-sandbox/src/index.ts"]
CMD []
