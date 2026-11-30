ARG NODE_JS_ALPINE_IMAGE_REFERENCE=node:24.22.2-alpine
FROM ${NODE_JS_ALPINE_IMAGE_REFERENCE}

ARG CLAUDE_CODE_APK_VERSION=2.1.323-r1
RUN wget -q -O /etc/apk/keys/claude-code.rsa.pub https://downloads.claude.ai/keys/claude-code.rsa.pub && printf '%s  %s\n' 395759c1f7449ef4cdef305a42e820f3c766d6090d142634ebdb049f113168b6 /etc/apk/keys/claude-code.rsa.pub | sha256sum -c - && apk add --no-cache --repository https://downloads.claude.ai/claude-code/apk/stable bash "claude-code=${CLAUDE_CODE_APK_VERSION}"

RUN addgroup -g 10001 claude && adduser -D -H -s /bin/bash -G claude -u 10001 claude && install -d -m 0700 -o claude -g claude /home/claude /workspace /var/lib/claude-code && ln -s /home/claude/.claude/.claude.json /var/lib/claude-code/.claude.json && ln -s /home/claude/.claude/settings.json /var/lib/claude-code/settings.json
COPY --chmod=0555 entrypoint.sh /usr/local/libexec/lixpi-claude-code

ENV HOME=/home/claude
ENV CLAUDE_CONFIG_DIR=/home/claude/.claude
ENV DISABLE_UPDATES=1
ENV CLAUDE_CODE_SKIP_PROMPT_HISTORY=1
ENV CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING=1
USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["/usr/local/libexec/lixpi-claude-code"]
CMD ["--no-chrome"]

