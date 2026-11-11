FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY . .
RUN npm run build:agents && npm prune --omit=dev --legacy-peer-deps

FROM node:22-bookworm-slim AS runtime-dependencies
WORKDIR /app
COPY workers/controller/package.json workers/controller/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS controller
WORKDIR /app
ENV NODE_ENV=production PORT=8080 BIZOBS_STATE_DIR=/app/state
RUN apt-get update && apt-get install -y --no-install-recommends procps ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=runtime-dependencies --chown=node:node /app/node_modules /app/node_modules
COPY --from=runtime-dependencies --chown=node:node /app/package.json /app/package.json
COPY --from=build --chown=node:node /app/server.js /app/otel.cjs /app/
COPY --from=build --chown=node:node /app/dist /app/dist
COPY --from=build --chown=node:node /app/routes /app/routes
COPY --from=build --chown=node:node /app/services /app/services
COPY --from=build --chown=node:node /app/lib /app/lib
COPY --from=build --chown=node:node /app/config /app/config
COPY --from=build --chown=node:node /app/middleware /app/middleware
COPY --from=build --chown=node:node /app/utils /app/utils
COPY --from=build --chown=node:node /app/agents /app/agents
COPY --from=build --chown=node:node /app/prompts /app/prompts
COPY --from=build --chown=node:node /app/templates /app/templates
COPY --from=build --chown=node:node /app/public /app/public
COPY --from=build --chown=node:node /app/skills /app/skills
COPY --from=build --chown=node:node /app/scripts /app/scripts
COPY --from=build --chown=node:node /app/api /app/api
COPY --from=build --chown=node:node /app/data/field-catalog.json /app/data/field-catalog.json
COPY --from=build --chown=node:node /app/python-agent /app/python-agent
RUN mkdir -p /app/state /app/logs /app/tmp /app/memory/vector/data /app/memory/history/data \
  && chown -R node:node /app/state /app/logs /app/tmp /app/memory /app/data
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health',{signal:AbortSignal.timeout(4000)}).then(response=>process.exit(response.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--require", "./otel.cjs", "server.js"]
