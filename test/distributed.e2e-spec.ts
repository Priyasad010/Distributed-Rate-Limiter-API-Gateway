/**
 * The "distributed" in Distributed Rate Limiter: two independent gateway instances (separate Nest
 * apps, separate in-process state) sharing one Redis must enforce ONE global quota.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';

const RAW_KEY = 'gw_live_distributed_e2e_key';
const HASH = createHash('sha256').update(RAW_KEY).digest('hex');

describe('Two gateway instances, one Redis (e2e)', () => {
  const tenantId = randomUUID();
  const apps: INestApplication[] = [];
  let redis: RedisService;

  const fakePrisma = {
    isHealthy: async () => true,
    requestLog: { createMany: async () => ({ count: 0 }) },
    apiKey: {
      findUnique: async ({ where }: { where: { keyHash: string } }) =>
        where.keyHash === HASH
          ? { id: 'k1', isActive: true, expiresAt: null, tenant: { id: tenantId, name: 'T', tier: 'FREE', upstreamUrl: 'http://x' } }
          : null,
    },
    rateLimitPolicy: {
      findUnique: async () => ({ algorithm: 'TOKEN_BUCKET', maxRequests: 10, windowSeconds: 60 }),
      update: async () => ({}),
    },
  };

  const boot = async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .compile();
    const app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    apps.push(app);
    return app;
  };

  beforeAll(async () => {
    await boot();
    await boot();
    redis = apps[0]!.get(RedisService);
  });

  afterAll(async () => {
    const keys = await redis.client.keys(`*${tenantId}*`);
    if (keys.length) await redis.client.del(...keys);
    await redis.client.del(`apikey:${HASH}`);
    await Promise.all(apps.map((a) => a.close()));
  });

  const hit = (app: INestApplication) =>
    request(app.getHttpServer()).patch('/api/v1/tenants/policy').set('x-api-key', RAW_KEY).send({});

  it('shares a single 10 req/min quota across instances under concurrent load', async () => {
    const [a, b] = apps as [INestApplication, INestApplication];
    // 60 concurrent requests, alternating between the two instances.
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => hit(i % 2 === 0 ? a : b)));
    const ok = results.filter((r) => r.status === 200).length;
    const blocked = results.filter((r) => r.status === 429).length;
    expect(ok).toBe(10); // not 20: each instance does not get its own bucket
    expect(blocked).toBe(50);

    expect(apps).toHaveLength(2); // genuinely two independent app instances
  });
});
