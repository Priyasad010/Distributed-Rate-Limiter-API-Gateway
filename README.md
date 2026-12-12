# Distributed Rate Limiter & API Gateway

[![CI](https://github.com/Priyasad010/Distributed-Rate-Limiter-API-Gateway/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/Priyasad010/Distributed-Rate-Limiter-API-Gateway/actions/workflows/ci.yml)
![NestJS](https://img.shields.io/badge/NestJS-11-e0234e)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Redis](https://img.shields.io/badge/Redis-Lua-dc382d)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Prisma-336791)

A multi-tenant **API gateway** that authenticates callers with hashed API keys, enforces **per-tenant rate limits with atomic Redis Lua scripts** (Token Bucket or Sliding Window), reverse-proxies requests to each tenant's upstream, caches `GET` responses in Redis, and records usage analytics.

> **Try it:** clone, `docker compose up -d`, `npm run start:dev`, open `http://localhost:3000/api/docs`. See [Run a live demo locally](#run-a-live-demo-locally) to share it through a public URL.

## Highlights

- **Race-free rate limiting.** Read-refill-spend-write runs as one Lua script inside Redis. 500 simultaneous requests against a 10/min quota admit **exactly 10**, verified in CI and in the benchmark below.
- **Truly distributed.** Two independent gateway instances sharing one Redis enforce one global quota (covered by an e2e test).
- **Two algorithms, switchable per tenant at runtime**, no redeploy: Token Bucket (bursty-friendly) and Sliding Window Log (exact).
- **Differential testing.** The Lua scripts are checked against independent TypeScript reference models over 60 random request sequences x 150 steps each (bursts, idles, refill boundaries).
- **Security by design.** API keys are shown once and stored only as SHA-256 hashes; keys are never forwarded upstream; cache entries are isolated per tenant and per `Authorization` value.
- **Resilient.** Redis outage → rate limiter fails open and cache degrades to pass-through; request logging is write-behind and never blocks a request.

## Screenshots

**Quota exhausted: `429` with `Retry-After` and `X-RateLimit-*` headers** (Swagger UI, free tier = 10 requests/min)

![429 Too Many Requests](docs/images/429.png)

**Per-tenant analytics:** totals, block rate, cache hit ratio and p95 latency from the write-behind request log

![Analytics summary](docs/images/analytics.png)

## Architecture

```mermaid
flowchart LR
    C[Client] -->|x-api-key| A

    subgraph GW[Gateway - NestJS]
      A[AuthGuard<br/>SHA-256 + cache-aside] --> R[RateLimitGuard<br/>atomic Lua]
      R --> P[Proxy + response cache]
      T[Telemetry middleware<br/>write-behind buffer]
    end

    A <-->|apikey:hash TTL 5m| RD[(Redis)]
    A -.->|cache miss| PG[(PostgreSQL)]
    R <-->|EVALSHA token bucket / sliding window| RD
    P <-->|cache:tenant:hash| RD
    P -->|GET / POST / ...| U[Tenant upstream]
    T -.->|batched createMany| PG
    PG --> AN[/api/v1/analytics/summary/]
```

### Request lifecycle

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Redis
    participant U as Upstream
    C->>G: GET /gateway/posts/1 (x-api-key)
    G->>R: GET apikey:sha256(key)
    alt cache miss
        G->>G: lookup in PostgreSQL, SET apikey:... EX 300
    end
    G->>R: EVALSHA rate-limit script (atomic)
    alt quota exhausted
        G-->>C: 429 + Retry-After + X-RateLimit-*
    else allowed
        G->>R: GET cache:tenant:hash(url+query)
        alt hit
            R-->>G: cached response
        else miss
            G->>U: forward request (timeout, no redirects)
            U-->>G: response
            G->>R: SET cache:... EX ttl (2xx only)
        end
        G-->>C: 200 + X-Cache + X-RateLimit-*
    end
    G--)G: buffer RequestLog (flushed in batches)
```

## Design decisions

| Decision | Why |
|---|---|
| **Single Lua script per check** | `GET` then `INCR` lets two requests read the same counter and both pass. Redis executes a script atomically, so concurrent requests serialize inside Redis, not in application code. |
| **Time from Redis `TIME`** | All gateway instances share one clock, so clock skew between app servers cannot grant extra quota. (Tests inject a clock for determinism.) |
| **Token Bucket vs Sliding Window** | Token Bucket: O(1) memory, allows short bursts up to capacity, refills continuously. Sliding Window Log: exact "N per any rolling window", but stores one entry per request. Tenants choose. |
| **Fail open on Redis errors** | A cache/limiter outage should degrade protection, not cause a full API outage. (Trade-off documented; flip to fail-closed if abuse risk outweighs availability.) |
| **Cache key = tenant + method/URL/query hash + `Authorization` hash** | Prevents one caller's data being served to another. Only 2xx `GET`s, not `no-store`/`private`, no `Set-Cookie`, <= 1 MB. |
| **Telemetry as middleware, not interceptor** | Interceptors run after guards, so requests rejected by the rate limiter (429) would be invisible and the block rate would read 0%. Listening to the response `finish` event sees every outcome. |
| **Write-behind log buffer** | Request handling only pushes to memory; rows are persisted with `createMany` every 5 s / 100 entries / on shutdown. Failed batches are re-queued; the buffer is capped. |
| **Policy cache with invalidation** | Policy lookups hit Redis (5 min TTL); `PATCH /policy` deletes the cached entry so changes apply immediately. |

## Tech stack

NestJS 11 · TypeScript (strict) · Redis (`ioredis`, Lua) · PostgreSQL + Prisma · Docker (multi-stage, non-root) · Jest + Supertest · GitHub Actions · Swagger/OpenAPI

## API

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/v1/tenants` | public | Register a tenant, create its default policy, return the raw API key **once** |
| `PATCH` | `/api/v1/tenants/policy` | API key | Change algorithm (`TOKEN_BUCKET` / `SLIDING_WINDOW`), `maxRequests`, `windowSeconds` |
| `ALL` | `/gateway/*` | API key + rate limit | Proxy to the tenant upstream (GET cached) |
| `GET` | `/api/v1/analytics/summary?hours=24` | API key | Requests, 429 block rate, cache hit ratio, avg and p95 latency |
| `GET` | `/health` | public | PostgreSQL + Redis connectivity (503 if degraded) |

Default quotas: **FREE 10 req/min**, **PRO 100 req/min**. Interactive docs at **`/api/docs`**.

Response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (epoch seconds), `Retry-After` (on 429), `X-Cache: HIT | MISS | BYPASS`.

### Try it

```bash
# 1. Register (the response contains your key exactly once)
curl -s -X POST localhost:3000/api/v1/tenants -H 'content-type: application/json' \
  -d '{"name":"Demo","email":"demo@example.com","upstreamUrl":"https://jsonplaceholder.typicode.com"}'

# 2. Call through the gateway twice: MISS, then HIT (remaining decreases both times)
curl -i -H "x-api-key: gw_live_..." localhost:3000/gateway/posts/1
curl -i -H "x-api-key: gw_live_..." localhost:3000/gateway/posts/1

# 3. Exceed the quota -> HTTP 429 with Retry-After
# 4. See what happened
curl -s -H "x-api-key: gw_live_..." localhost:3000/api/v1/analytics/summary
```

## Getting started

**Requirements:** Node 20+, Docker (or free Neon + Upstash accounts).

```bash
git clone https://github.com/Priyasad010/Distributed-Rate-Limiter-API-Gateway.git
cd Distributed-Rate-Limiter-API-Gateway
cp .env.example .env
npm ci
docker compose up -d                 # PostgreSQL (host port 5433) + Redis (6379), memory-capped for small machines
npx prisma migrate deploy
npm run start:dev                    # http://localhost:3000/api/docs
```

Low on RAM? Skip Docker entirely: put a **Neon** connection string in `DATABASE_URL` and an **Upstash** `rediss://` URL in `REDIS_URL`.

Run the whole stack from the production image:

```bash
docker compose --profile app up --build      # app on http://localhost:3000
```

### Configuration

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | - | PostgreSQL connection string |
| `REDIS_URL` | - | `redis://` or `rediss://` (TLS) |
| `PORT` | `3000` | HTTP port |
| `CACHE_TTL_SECONDS` | `60` | TTL of cached upstream `GET` responses |
| `UPSTREAM_TIMEOUT_MS` | `10000` | Upstream timeout (-> `504`) |
| `TELEMETRY_FLUSH_INTERVAL_MS` | `5000` | RequestLog flush interval |
| `TELEMETRY_BATCH_SIZE` | `100` | Flush early at this many buffered rows |

## Run a live demo locally

Expose your local gateway through a free [Cloudflare Quick Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) (no account needed):

```bash
docker compose up -d && npm run start:dev          # terminal 1
cloudflared tunnel --protocol http2 --url http://localhost:3000   # terminal 2
```

`cloudflared` prints a `https://<random-words>.trycloudflare.com` URL; open `/api/docs` on it. Then in Swagger:

1. `POST /api/v1/tenants` with an `upstreamUrl` such as `https://jsonplaceholder.typicode.com`; copy the `gw_live_...` key (shown once).
2. **Authorize** with that key.
3. `GET /gateway/posts/1` repeatedly: `X-RateLimit-Remaining` drops, `X-Cache` goes `MISS` then `HIT`, and the 11th call in a minute returns `429` with `Retry-After`.

The URL lasts only while the tunnel runs; stop it with `Ctrl+C` when finished.

## Testing

```bash
npm test               # 46 unit tests + coverage gate (~97% on logic)
npm run test:e2e       # 28 e2e tests against real Redis + PostgreSQL
```

- **Atomicity:** 50 concurrent requests → exactly 10 succeed (Token Bucket); 40 → exactly 5 (Sliding Window).
- **Exact cutoff:** requests 1-10 return `200`, request 11 returns `429` with `Retry-After`.
- **Math:** controlled-clock tests for refill rate, capacity cap and rolling-window expiry, plus the differential suite against reference models.
- **Distributed:** two app instances, one Redis, one quota.
- **Pipeline:** auth → rate limit → proxy → cache → telemetry → analytics, including a local upstream server.
- CI (`.github/workflows/ci.yml`) runs lint, build, unit tests with a coverage gate and the e2e suite on every push and PR, using real Postgres and Redis service containers.

## Benchmarks

`node scripts/benchmark.js` (dependency-free). Measured on a developer laptop: Windows 11, 12 threads, Node 24, **single gateway instance, load generator on the same machine**, Redis and PostgreSQL in Docker Desktop, mock upstream with a fixed 25 ms delay, 50 concurrent connections, 8 s per scenario. Treat these as relative numbers, not a capacity claim.

| Scenario | Requests | Req/s | avg ms | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|
| Cache **MISS** (every request reaches upstream) | 4,889 | 611 | 81.8 | 68.8 | 151.8 | 547.0 |
| Cache **HIT** (served from Redis) | 9,992 | 1,249 | 40.0 | 38.4 | 59.0 | 69.2 |

**Concurrency correctness:** 500 simultaneous requests against a 10/min quota → **10 allowed, 490 blocked (429)** in ~1.2 s.

Caching roughly **doubles throughput and halves latency** here even with a fast 25 ms upstream; with a realistic remote upstream the gap is much larger (a cold request to a public API measured ~2.7 s vs. milliseconds on a hit). The HIT path is bounded by its three Redis round trips (key lookup, rate-limit script, cache read) through Docker Desktop; a managed Redis co-located with the app would change absolute numbers.

## Deployment (free tier)

1. **Neon** (PostgreSQL): create a project, copy the connection string (use the direct, non-pooled one so `prisma migrate deploy` works), keep `?sslmode=require`.
2. **Upstash** (Redis): create a database, copy the `rediss://default:<password>@<host>:6379` URL.
3. **Render**: *New → Blueprint* → select this repo (`render.yaml` is included) → set the secrets `DATABASE_URL` and `REDIS_URL`. The container applies migrations on boot (`prisma migrate deploy`) and `/health` is used as the health check.
4. Open `https://<service>.onrender.com/api/docs`. (Free instances sleep when idle; the first request can take a while.)

The same `Dockerfile` works on Koyeb or any container host.

## Security notes and known limitations

- **SSRF:** tenants choose their `upstreamUrl`, so a hostile tenant could point the gateway at internal addresses. Redirects are not followed and the request path cannot change the upstream origin, but production use should add an allow/deny list (block private, loopback and link-local ranges, including cloud metadata endpoints) at registration and at connect time.
- **Tenant registration is open** (as specified). Add authentication, CAPTCHA or an admin approval step before exposing it publicly.
- **CORS** is open and keys travel in a header: serve over HTTPS only.
- Request bodies are forwarded for JSON and form encodings; **multipart/file uploads are not proxied**.
- Rate limiting is per tenant, not per end-user IP.
- Fail-open behaviour on Redis outage is a deliberate availability trade-off (see above).

## Project structure

```
src/
  common/            decorators (@Public, @CurrentTenant), exception filter, telemetry middleware
  infrastructure/    prisma/ (PrismaService), redis/ (RedisService)
  modules/
    auth/            API key generation + hashing, AuthGuard
    tenants/         registration, policy management
    rate-limiter/    Lua scripts, RateLimiterService, RateLimitGuard
    proxy/           reverse proxy + Redis response cache
    analytics/       telemetry buffer, summary endpoint
  health/            dependency health check
prisma/              schema + migrations
test/                e2e + differential + distributed suites
scripts/benchmark.js load test
```

## License

MIT
