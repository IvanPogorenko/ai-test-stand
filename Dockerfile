ARG NODE_IMAGE=node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752
ARG BROWSER_IMAGE=mcr.microsoft.com/playwright:v1.56.1-noble@sha256:f1e7e01021efd65dd1a2c56064be399f3e4de00fd021ac561325f2bfbb2b837a

FROM ${NODE_IMAGE} AS dependencies
WORKDIR /stand
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
COPY app/package.json app/package.json
COPY runner/package.json runner/package.json
COPY verifier/package.json verifier/package.json

FROM dependencies AS app-deps
RUN npm ci --workspace app --omit=dev --no-audit --no-fund

FROM dependencies AS runner-deps
RUN npm ci --workspace runner --omit=dev --no-audit --no-fund

FROM dependencies AS verifier-deps
RUN npm ci --workspace verifier --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE} AS app
ARG NODE_IMAGE
LABEL org.opencontainers.image.source="https://github.com/IvanPogorenko/ai-test-stand" \
      org.opencontainers.image.base.name="${NODE_IMAGE}"
WORKDIR /stand
COPY --from=app-deps /stand/node_modules node_modules
COPY app app
COPY shared shared
COPY experiments experiments
USER node
CMD ["node", "app/server.js"]

FROM ${NODE_IMAGE} AS runner
ARG NODE_IMAGE
LABEL org.opencontainers.image.source="https://github.com/IvanPogorenko/ai-test-stand" \
      org.opencontainers.image.base.name="${NODE_IMAGE}"
WORKDIR /stand
COPY --from=runner-deps /stand/node_modules node_modules
COPY runner runner
COPY shared shared
USER node
CMD ["node", "runner/server.js"]

FROM ${BROWSER_IMAGE} AS verifier
ARG BROWSER_IMAGE
LABEL org.opencontainers.image.source="https://github.com/IvanPogorenko/ai-test-stand" \
      org.opencontainers.image.base.name="${BROWSER_IMAGE}"
WORKDIR /stand
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=verifier-deps /stand/node_modules node_modules
COPY verifier verifier
COPY shared shared
COPY experiments experiments
USER pwuser
CMD ["node", "verifier/worker.js"]
