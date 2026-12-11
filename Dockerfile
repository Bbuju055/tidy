# Tidy - single container: API + poller + built admin UI.
# Built with `az acr build` (no local Docker needed) or plain `docker build`.

# Pinned to the Bun version CI uses; Dependabot proposes updates.
FROM oven/bun:1.3.14 AS build
WORKDIR /app

# Install workspace dependencies with a warm cache layer.
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN bun install --frozen-lockfile

# Build the admin UI to static files; the API serves them in production.
COPY . .
RUN bun run --cwd apps/web build

FROM oven/bun:1.3.14 AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Ledger lives on a mounted volume in real deployments (see docs/AZURE-DEPLOYMENT.md).
ENV DATA_DIR=/data
# Listen on every interface inside the container; ADMIN_TOKENS guards the admin API.
ENV HOST=0.0.0.0

COPY --from=build /app /app
# Run as the image's unprivileged "bun" user, not root. The app folder stays
# owned by root, so the process can't rewrite its own code; only the ledger
# folder is writable.
RUN mkdir -p /data && chown bun:bun /data
USER bun

EXPOSE 3001
CMD ["bun", "run", "apps/api/src/index.ts"]
