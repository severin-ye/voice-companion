# Build from repository root: docker build -f deploy/Dockerfile -t voice-companion-server:<version> .
FROM node:24-bookworm-slim AS build
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.server.json ./
COPY server ./server
COPY shared ./shared
RUN npm run build:server

FROM node:24-bookworm-slim AS production-dependencies
WORKDIR /dependencies
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production SUMOER_DATA_DIR=/var/lib/sumoer SUMOER_ENV_PATH=/run/secrets/server.env SUMOER_LISTEN_HOST=0.0.0.0 SUMOER_PORT=8787
WORKDIR /app
COPY --from=production-dependencies /dependencies/node_modules ./node_modules
COPY --from=build /build/dist-server ./dist-server
COPY package.json package-lock.json ./
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY server/growth/dsh-fish.LICENSE ./server/growth/dsh-fish.LICENSE
COPY config/persona/sumoer.md ./config/persona/sumoer.md
COPY config/memory/initial-memory.txt ./config/memory/initial-memory.txt
COPY web/usage ./web/usage
COPY scripts/start-server.mjs scripts/server-config.mjs scripts/server-check.mjs ./scripts/
RUN mkdir -p /var/lib/sumoer && chown node:node /var/lib/sumoer
USER node
VOLUME ["/var/lib/sumoer"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=8s --start-period=45s --retries=3 CMD ["node", "scripts/server-check.mjs"]
CMD ["node", "scripts/start-server.mjs"]
