# WhatsApp MCP (Baileys) for the Bifrost gateway. Node runs the TypeScript sources directly (type stripping).
FROM node:24-bookworm-slim AS deps
WORKDIR /app
# better-sqlite3 normally uses a prebuilt binary; the toolchain is only a fallback.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
ENV NODE_ENV=production TZ=Europe/Amsterdam DATA_DIR=/data PORT=47830
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN rm -f src/*.test.ts src/test-helpers.ts && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 47830
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||47830)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/main.ts"]
