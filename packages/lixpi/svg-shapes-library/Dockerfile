ARG NODE_JS_ALPINE_IMAGE_REFERENCE=node:24.22.2-alpine
FROM ${NODE_JS_ALPINE_IMAGE_REFERENCE}
WORKDIR /app
COPY packages/lixpi/svg-shapes-library/scripts/serve.ts ./scripts/serve.ts
COPY packages/lixpi/svg-shapes-library/src/http-server.ts ./src/http-server.ts
ENV SHAPES_LIBRARY_ROOT=/library
USER node
EXPOSE 3004
CMD ["node", "scripts/serve.ts"]
