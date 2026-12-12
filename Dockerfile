# syntax=docker/dockerfile:1

# ---------- base: Alpine + OpenSSL (required by the Prisma query engine) ----------
FROM node:22-alpine AS base
RUN apk add --no-cache openssl
WORKDIR /app

# ---------- build: full deps, generate Prisma client, compile TypeScript ----------
FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

# ---------- prod-deps: runtime dependencies only ----------
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY prisma ./prisma
RUN npx prisma generate

# ---------- runtime: small, non-root, self-migrating ----------
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=3000
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY prisma ./prisma
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
# Apply pending migrations, then start. `migrate deploy` is idempotent and safe on every boot.
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && node dist/main"]
