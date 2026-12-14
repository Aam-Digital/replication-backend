FROM node:26.15.0-alpine AS builder

USER node

WORKDIR /usr/src/app

COPY --chown=node:node package*.json ./

RUN npm ci

COPY --chown=node:node . .

RUN npm run build

FROM node:26.15.0-alpine AS runtime

USER node

WORKDIR /usr/src/app

COPY --chown=node:node package*.json ./

# Some packages enable optimization when this is set
ENV NODE_ENV="production"

# Install only production dependencies in the final image.
RUN npm ci --omit=dev

COPY --from=builder --chown=node:node /usr/src/app/dist ./dist

# Runtime configuration (including secrets) must be provided externally,
# e.g. via `docker run -e ...`, docker compose, or your orchestrator.

# The root path is forwarded to CouchDB, so the container is also reported
# unhealthy when the database is not reachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["sh", "-c", "wget -q -O /dev/null \"http://localhost:${PORT:-3000}/\" || exit 1"]

# Start the server using the production build
CMD ["node", "dist/main.js"]