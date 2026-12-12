# Distributed Rate Limiter & API Gateway

Multi-tenant API gateway: NestJS 11 + TypeScript (strict) + Redis (ioredis) + PostgreSQL (Prisma) + Docker.
Source of truth: `SE Intern Portfolio Project Roadmap.pdf`. Build ONE phase at a time; stop for confirmation between phases.

## Request pipeline
1. `AuthGuard`: `x-api-key` -> SHA-256 -> Redis cache (5 min TTL) -> PostgreSQL fallback.
2. `RateLimitGuard`: atomic Redis Lua script (Token Bucket or Sliding Window), per-tenant policy.
3. Inject `X-RateLimit-Limit/Remaining/Reset`; HTTP 429 + `Retry-After` when exceeded.
4. Proxy `/gateway/*` to tenant upstream; cache GET responses in Redis (`X-Cache: HIT|MISS`); log telemetry asynchronously.

## Structure
`src/common/{decorators,filters,interceptors}`, `src/modules/{auth,tenants,rate-limiter,proxy,analytics}`,
`src/infrastructure/{prisma,redis}`, `src/health`, `prisma/schema.prisma`, `test/`.

## Standards
- Strict TypeScript, no `any`. DTOs with `class-validator`; global `ValidationPipe` (whitelist).
- Rate limiting MUST be a single atomic Lua script (never GET-then-INCR).
- API keys: prefix `gw_live_`, store only SHA-256 hash, show raw key once.
- Config via `.env` (see `.env.example`); local Docker OR Neon (Postgres) + Upstash (Redis). Never commit `.env`.
- Swagger at `/api/docs` (`/docs` redirects). Jest unit tests + Supertest E2E for every core module.
- Models: Tenant, ApiKey, RateLimitPolicy, RequestLog.

## Commands (Windows: run from Git Bash; `npm run` breaks on the `&` in the folder path)
`node_modules/.bin/nest build` | `node_modules/.bin/eslint "{src,test}/**/*.ts"` | `node_modules/.bin/jest` | `node_modules/.bin/jest --config ./test/jest-e2e.json`
(If the folder is renamed to remove `&`, plain `npm run build|lint|test|test:e2e` works.)

## Milestones
- [x] Day 1 Bootstrap & Docker
- [x] Day 2 Prisma schema, Tenants + Auth modules, API keys, Redis key cache
- [x] Day 3 Lua Token Bucket / Sliding Window, RateLimitGuard, headers
- [x] Day 4 Proxy `/gateway/*` + Redis GET cache
- [x] Day 5 Telemetry interceptor + `/api/v1/analytics/summary`
- [x] Day 6 Unit + E2E burst tests, GitHub Actions CI
- [x] Day 7 (deploy to Neon/Upstash/Render still manual) Multi-stage Dockerfile, Neon/Upstash/Render deploy, README with diagram + benchmarks
