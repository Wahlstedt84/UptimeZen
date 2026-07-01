# UptimeZen — zero-dependency uptime monitor.
# Uses Node's built-in node:sqlite, so there is nothing to compile and no npm
# packages to install. The only OS additions are `ping` (for ICMP checks) and
# CA certificates (for validating HTTPS targets).
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/data/uptimezen.db

RUN apt-get update \
    && apt-get install -y --no-install-recommends iputils-ping ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy manifest first (kept for layer caching / future deps).
COPY package.json ./

# Application source.
COPY src ./src
COPY public ./public
COPY config ./config

RUN mkdir -p /app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
