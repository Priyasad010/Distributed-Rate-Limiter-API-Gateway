import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';
import { RateLimiterService } from '../src/modules/rate-limiter/rate-limiter.service';

/** In-memory stand-ins so the e2e suite needs no Docker. */
function createFakes() {
  const tenants = new Map<string, Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  const keys = new Map<string, Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  const policies = new Map<string, Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  let seq = 0;

  const prisma = {
    isHealthy: async () => true,
    requestLog: { createMany: async () => ({ count: 0 }) },
    tenant: {
      create: async ({ data }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
        if ([...tenants.values()].some((t) => t.email === data.email)) {
          const { Prisma } = await import('@prisma/client');
          throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
        }
        const id = `t${++seq}`;
        const tenant = { id, name: data.name, email: data.email, tier: data.tier, upstreamUrl: data.upstreamUrl };
        const policy = { id: `p${id}`, tenantId: id, ...data.policy.create };
        tenants.set(id, tenant);
        policies.set(id, policy);
        keys.set(data.apiKeys.create.keyHash, { id: `k${id}`, isActive: true, expiresAt: null, tenantId: id });
        return { ...tenant, policy };
      },
    },
    apiKey: {
      findUnique: async ({ where }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
        const key = keys.get(where.keyHash);
        return key ? { ...key, tenant: tenants.get(key.tenantId) } : null;
      },
    },
    rateLimitPolicy: {
      update: async ({ where, data }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
        const next = { ...policies.get(where.tenantId), ...data };
        policies.set(where.tenantId, next);
        return next;
      },
    },
  };

  const store = new Map<string, string>();
  const redis = {
    isHealthy: async () => true,
    client: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      del: async (k: string) => (store.delete(k) ? 1 : 0),
    },
  };
  return { prisma, redis, store };
}

describe('Tenants & Auth (e2e)', () => {
  let app: INestApplication;
  let fakes: ReturnType<typeof createFakes>;

  beforeAll(async () => {
    fakes = createFakes();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(fakes.prisma)
      .overrideProvider(RedisService).useValue(fakes.redis)
      // Throttling is covered against real Redis in rate-limiter.e2e-spec.ts.
      .overrideProvider(RateLimiterService).useValue({
        consume: async () => ({ allowed: true, limit: 10, remaining: 9, resetEpochSeconds: 0, retryAfterSeconds: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const body = { name: 'Acme', email: 'dev@acme.io', upstreamUrl: 'http://localhost:4000' };

  it('GET /health is public and reports dependencies', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', postgres: 'up', redis: 'up' });
  });

  it('POST /api/v1/tenants rejects invalid payloads (400)', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/tenants')
      .send({ name: 'x', email: 'nope', upstreamUrl: 'ftp://bad', extra: 1 })
      .expect(400);
  });

  it('registers a tenant, rejects duplicates, and authenticates with the issued key', async () => {
    const created = await request(app.getHttpServer()).post('/api/v1/tenants').send(body).expect(201);
    expect(created.body.apiKey).toMatch(/^gw_live_/);
    expect(created.body.policy).toMatchObject({ algorithm: 'TOKEN_BUCKET', maxRequests: 10, windowSeconds: 60 });

    await request(app.getHttpServer()).post('/api/v1/tenants').send(body).expect(409);

    const patched = await request(app.getHttpServer())
      .patch('/api/v1/tenants/policy')
      .set('x-api-key', created.body.apiKey)
      .send({ algorithm: 'SLIDING_WINDOW', maxRequests: 25 })
      .expect(200);
    expect(patched.body).toMatchObject({ algorithm: 'SLIDING_WINDOW', maxRequests: 25 });

    // The lookup was cached in Redis under the key's hash, never the raw key.
    const cachedKeys = [...fakes.store.keys()];
    expect(cachedKeys.some((k) => k.startsWith('apikey:'))).toBe(true);
    expect(cachedKeys.some((k) => k.includes(created.body.apiKey))).toBe(false);
  });

  it('PATCH /api/v1/tenants/policy requires a valid key (401)', async () => {
    await request(app.getHttpServer()).patch('/api/v1/tenants/policy').send({ maxRequests: 5 }).expect(401);
    await request(app.getHttpServer())
      .patch('/api/v1/tenants/policy')
      .set('x-api-key', 'gw_live_wrong')
      .send({ maxRequests: 5 })
      .expect(401);
  });
});
