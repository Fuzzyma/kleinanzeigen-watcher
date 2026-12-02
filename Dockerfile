FROM node:24.21.0-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:24.21.0-bookworm-slim AS app
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/backup.mjs ./scripts/backup.mjs
RUN mkdir /state && chown node:node /state && chmod 700 /state
USER node
ENV NODE_ENV=production STATE_DIR=/state USERS_DIR=/run/users
CMD ["node", "dist/main.js"]

FROM app AS runner
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global @openai/codex@0.156.1 && mkdir -p /agent-auth/codex && chown -R node:node /agent-auth
USER node
ENV CODEX_HOME=/agent-auth/codex
CMD ["node", "dist/runner.js"]
