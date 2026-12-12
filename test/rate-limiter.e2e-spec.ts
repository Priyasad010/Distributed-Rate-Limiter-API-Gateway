/**
 * Integration tests against a REAL Redis (docker compose up -d redis).
 * They exercise the Lua scripts themselves, so a mock would prove nothing.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Algorithm } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';
import { RateLimiterService } from '../src/modules/rate-limiter/rate-limiter.service';

const RAW_KEY = 'gw_live_integration_test_key';
const HASH = createHash('sha256').update(RAW_KEY).digest('hex');

describe('Rate limiter (real Redis)', () => {
  let app: INestApplication;
  let limiter: RateLimiterService;
  let redis: RedisService;
  const tenantId = randomUUID();
  const policy = { algorithm: 'TOKEN_BUCKET' as Algorithm, maxRequests: 10, windowSeconds: 60 };

  const fakePrisma = {
    isHealthy: async () => true,
    requestLog: { createMany: async () => ({ count: 0 }) },
    apiKey: {
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        where.keyHash === HASH
          ? {
              id: 'k1',
              isActive: true,
              expiresAt: null,
              tenant: { id: tenantId, name: 'T', tier: 'FREE', upstreamUrl: 'http://x' },
            }
          : null,
    },
    rateLimitPolicy: {
      findUnique: async () => ({ ...policy }),
      // Like Prisma, treat `undefined` fields as "leave unchanged".
      update: async ({ data }: { data: object }) =>
        Object.assign(policy, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))),
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    limiter = app.get(RateLimiterService);
    redis = app.get(RedisService);
  });

  afterAll(async () => {
    const keys = await redis.client.keys(`*${tenantId}*`);
    if (keys.length) await redis.client.del(...keys);
    await redis.client.del(`apikey:${HASH}`);
    await app.close();
  });

  const reset = async () => {
    const keys = await redis.client.keys(`*${tenantId}*`);
    if (keys.length) await redis.client.del(...keys);
    policy.algorithm = 'TOKEN_BUCKET';
    policy.maxRequests = 10;
    policy.windowSeconds = 60;
  };
  beforeEach(reset);

  describe('Token Bucket math (controlled clock)', () => {
    const p = { algorithm: 'TOKEN_BUCKET' as Algorithm, maxRequests: 10, windowSeconds: 60 };
    const T0 = 1_800_000_000_000;

    it('allows exactly `capacity` requests, then blocks with a correct retry time', async () => {
      const results = [];
      for (let i = 0; i < 11; i++) results.push(await limiter.check(tenantId, p, T0));
      expect(results.slice(0, 10).every((r) => r.allowed)).toBe(true);
      expect(results.map((r) => r.remaining).slice(0, 10)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
      expect(results[10]).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 6 });
    });

    it('refills continuously at capacity/window tokens per second', async () => {
      for (let i = 0; i < 10; i++) await limiter.check(tenantId, p, T0);
      expect((await limiter.check(tenantId, p, T0 + 5_000)).allowed).toBe(false); // 0.83 token
      expect((await limiter.check(tenantId, p, T0 + 6_000)).allowed).toBe(true); // 1 token
      expect((await limiter.check(tenantId, p, T0 + 6_000)).allowed).toBe(false);
    });

    it('never refills beyond capacity', async () => {
      await limiter.check(tenantId, p, T0);
      const r = await limiter.check(tenantId, p, T0 + 10 * 60_000);
      expect(r.remaining).toBe(9);
    });
  });

  describe('Sliding Window math (controlled clock)', () => {
    const p = { algorithm: 'SLIDING_WINDOW' as Algorithm, maxRequests: 3, windowSeconds: 10 };
    const T0 = 1_800_000_000_000;

    it('enforces the limit over any rolling window and recovers as entries expire', async () => {
      expect((await limiter.check(tenantId, p, T0)).allowed).toBe(true);
      expect((await limiter.check(tenantId, p, T0 + 3_000)).allowed).toBe(true);
      expect((await limiter.check(tenantId, p, T0 + 6_000)).allowed).toBe(true);
      const blocked = await limiter.check(tenantId, p, T0 + 9_000);
      expect(blocked).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 1 });
      // The oldest entry (T0) leaves the window after 10s -> exactly one slot frees up.
      expect((await limiter.check(tenantId, p, T0 + 10_001)).allowed).toBe(true);
      expect((await limiter.check(tenantId, p, T0 + 10_002)).allowed).toBe(false);
    });
  });

  describe('HTTP behaviour (Supertest)', () => {
    const hit = () =>
      request(app.getHttpServer()).patch('/api/v1/tenants/policy').set('x-api-key', RAW_KEY).send({});

    it('returns 429 on exactly the 11th request in a burst, with correct headers', async () => {
      const statuses: number[] = [];
      let last: request.Response | undefined;
      for (let i = 0; i < 11; i++) {
        last = await hit();
        statuses.push(last.status);
        if (i === 0) {
          expect(last.headers['x-ratelimit-limit']).toBe('10');
          expect(last.headers['x-ratelimit-remaining']).toBe('9');
          expect(Number(last.headers['x-ratelimit-reset'])).toBeGreaterThan(Date.now() / 1000);
        }
      }
      expect(statuses).toEqual([...Array(10).fill(200), 429]);
      expect(last!.headers['retry-after']).toBeDefined();
      expect(Number(last!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(last!.headers['x-ratelimit-remaining']).toBe('0');
      expect(last!.body.message).toBe('Rate limit exceeded');
    });

    it('is atomic: 50 concurrent requests -> exactly 10 succeed (Token Bucket)', async () => {
      const res = await Promise.all(Array.from({ length: 50 }, hit));
      expect(res.filter((r) => r.status === 200)).toHaveLength(10);
      expect(res.filter((r) => r.status === 429)).toHaveLength(40);
    });

    it('is atomic: 40 concurrent requests -> exactly 5 succeed (Sliding Window)', async () => {
      policy.algorithm = 'SLIDING_WINDOW';
      policy.maxRequests = 5;
      await redis.client.del(`policy:${tenantId}`);
      const res = await Promise.all(Array.from({ length: 40 }, hit));
      expect(res.filter((r) => r.status === 200)).toHaveLength(5);
      expect(res.filter((r) => r.status === 429)).toHaveLength(35);
    });

    it('does not throttle or require a key on public routes', async () => {
      for (let i = 0; i < 15; i++) await request(app.getHttpServer()).get('/health').expect(200);
    });

    it('returns 401 before consuming quota when the key is invalid', async () => {
      await request(app.getHttpServer())
        .patch('/api/v1/tenants/policy')
        .set('x-api-key', 'gw_live_nope')
        .send({})
        .expect(401);
    });
  });
});
