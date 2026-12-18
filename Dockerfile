# syntax=docker/dockerfile:1

FROM node:24-slim AS base
WORKDIR /app
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.30.2 --activate

FROM base AS web-build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contract/package.json packages/contract/package.json
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @pupa/web...
COPY packages/contract packages/contract
COPY web web
RUN pnpm --filter @pupa/web exec vite build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contract/package.json packages/contract/package.json
COPY web/package.json web/package.json
RUN pnpm install --prod --frozen-lockfile --ignore-scripts --filter pupa --filter @pupa/contract

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/contract/package.json ./packages/contract/package.json
COPY --from=prod-deps /app/packages/contract/node_modules ./packages/contract/node_modules
COPY packages/contract/src ./packages/contract/src
COPY src/runtime ./src/runtime
COPY src/machine ./src/machine
COPY src/server ./src/server
COPY --from=web-build /app/dist/web ./dist/web

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8787
CMD ["node", "--optimize-for-size", "--import", "./src/server/instrumentation.ts", "src/server/main.ts"]
