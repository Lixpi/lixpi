ARG NODE_JS_ALPINE_IMAGE_REFERENCE=node:24.22.2-alpine
FROM ${NODE_JS_ALPINE_IMAGE_REFERENCE}

# Node, Bash, and the unprivileged workspace shared by the agent environments.
RUN apk add --no-cache bash && addgroup -g 10001 agent && adduser -D -H -s /bin/bash -G agent -u 10001 agent && install -d -m 0700 -o agent -g agent /workspace

USER 10001:10001
WORKDIR /workspace
CMD ["/bin/bash"]
