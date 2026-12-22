ARG PLAYWRIGHT_IMAGE_REFERENCE=mcr.microsoft.com/playwright:v1.65.2-noble
ARG PNPM_VERSION=12.16.1

FROM ${PLAYWRIGHT_IMAGE_REFERENCE} AS builder
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}"
WORKDIR /usr/src/service
COPY services/canvas-renderer/ .
COPY packages/lixpi/capability-system ./packages/lixpi/capability-system
COPY packages/lixpi/canvas-engine ./packages/lixpi/canvas-engine
COPY packages/lixpi/canvas-components ./packages/lixpi/canvas-components
COPY packages/lixpi/constants ./packages/lixpi/constants
COPY packages/lixpi/debug-tools ./packages/lixpi/debug-tools
COPY packages/lixpi/prosemirror ./packages/lixpi/prosemirror
COPY packages/lixpi/prosemirror-themes ./packages/lixpi/prosemirror-themes
COPY packages/lixpi/test-utils ./packages/lixpi/test-utils
COPY packages/lixpi/ui-kit ./packages/lixpi/ui-kit
COPY packages/lixpi/themes ./packages/lixpi/themes
COPY packages/lixpi/ui-primitives ./packages/lixpi/ui-primitives
COPY packages/lixpi/svg-primitives ./packages/lixpi/svg-primitives
COPY packages/lixpi/svg-shapes-library/package.json ./packages/lixpi/svg-shapes-library/package.json
COPY packages/lixpi/svg-shapes-library/src ./packages/lixpi/svg-shapes-library/src
COPY packages/lixpi/web-client-service-factory ./packages/lixpi/web-client-service-factory
RUN pnpm install && pnpm run build

FROM ${PLAYWRIGHT_IMAGE_REFERENCE}
WORKDIR /usr/src/service
ENV NODE_ENV=production
COPY --from=builder /usr/src/service .
RUN install -d -m 0700 -o pwuser /run/lixpi-canvas-renderer
USER pwuser
CMD ["node", "src/main.ts"]
