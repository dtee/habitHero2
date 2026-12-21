# Habit Hero — production image (npm workspaces monorepo: server + web)
# Mirrors the old repo's setup: Node 20 slim, build at image-build time,
# serve the Express API + the built React frontend from one container.

FROM node:20-slim

WORKDIR /app

# Household timezone (overridable at runtime with -e TZ=...)
ENV TZ=America/Los_Angeles

# 1. Dependency layer — cached unless package manifests change.
#    Workspaces: copy root + each workspace manifest together so
#    `npm ci` can resolve the workspace tree.
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/

# Install ALL deps (incl. dev) so TypeScript + Vite can build.
# NOTE: NODE_ENV must NOT be 'production' here — npm would skip
# devDependencies and `tsc`/`vite` would be missing (exit 127).
RUN npm ci

# 2. Build layer — compile the server (tsc) and the web app (vite).
COPY server/ ./server/
COPY web/ ./web/
COPY specs/ ./specs/
RUN npm run build

# 3. Runtime layer — prune dev dependencies, keep only production deps.
RUN npm prune --omit=dev

# Now that the build is done and dev deps are pruned, mark production.
ENV NODE_ENV=production

# 4. App code the server needs at runtime.
#    NOTE: index.ts serves ../web/dist relative to process.cwd(), so the
#    web build must sit at /app/web/dist (it does — web/ was copied whole).
ENV PORT=3000
EXPOSE 3000

# Runtime config comes from env: DATABASE_URL, SESSION_SECRET, APP_SECRET.
# Integration credentials (AdGuard/OPNsense) live in the settings table.
CMD ["node", "server/dist/index.js"]
