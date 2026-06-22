# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# claude-codex-bridge — multi-stage image
#
# Stage 1 (builder): install ALL deps and compile TypeScript -> dist/.
# Stage 2 (runtime):  install production deps only and copy the compiled output.
#
# The server speaks MCP over stdio, so it is launched per-session by the client
# with `docker run -i --rm ...` (see README). There is no long-running daemon
# port to expose.
# ─────────────────────────────────────────────────────────────────────────────

# ---- Stage 1: build ----------------------------------------------------------
FROM node:22-slim AS builder
WORKDIR /app

# Install dependencies first for better layer caching. `--ignore-scripts`
# prevents the `prepare` hook (which runs `tsc`) from firing before sources are
# present; we build explicitly below.
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts

# Compile.
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Stage 2: runtime --------------------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only. `--ignore-scripts` again skips the build hook
# (there are no dev deps / no tsc in this stage).
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Compiled application.
COPY --from=builder /app/dist ./dist

# Drop privileges — the base image ships a non-root `node` user.
USER node

# The default sandbox root for file-reading tools. Mount your repo here at
# runtime: `-v /path/to/repo:/workspace` and set WORKSPACE_ROOT=/workspace.
ENV WORKSPACE_ROOT=/workspace

# stdio MCP server. Requires `docker run -i` so stdin stays open.
ENTRYPOINT ["node", "dist/server.js"]
