/**
 * End-to-end telemetry: real PostgreSQL + real Redis (docker compose up -d) + a throwaway upstream.
 * Exercises gateway traffic -> buffered RequestLog rows -> /api/v1/analytics/summary.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';
import { TelemetryService } from '../src/modules/analytics/telemetry.service';

describe('Telemetry & analytics (e2e, real Postgres + Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let telemetry: TelemetryService;
  let upstream: Server;
  let tenantId = '';
  let apiKey = '';

  const settle = () => new Promise((r) => setTimeout(r, 60)); // let `finish` handlers run

  beforeAll(async () => {
    upstream = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    telemetry = app.get(TelemetryService);

    const created = await request(app.getHttpServer())
      .post('/api/v1/tenants')
      .send({ name: 'Analytics E2E', email: `analytics-${Date.now()}@example.com`, upstreamUrl })
      .expect(201);
    tenantId = created.body.tenantId;
    apiKey = created.body.apiKey;
  });

  afterAll(async () => {
    await telemetry.flush();
    if (tenantId) {
      const keys = await redis.client.keys(`*${tenantId}*`);
      if (keys.length) await redis.client.del(...keys);
      await prisma.tenant.delete({ where: { id: tenantId } }); // cascades to keys, policy and logs
    }
    await app.close();
    await new Promise((r) => upstream.close(r));
  });

  const setLimit = async (maxRequests: number) => {
    await prisma.rateLimitPolicy.update({ where: { tenantId }, data: { maxRequests } });
    const keys = await redis.client.keys(`*${tenantId}*`);
    const stale = keys.filter((k) => k.startsWith('policy:') || k.startsWith('rl:'));
    if (stale.length) await redis.client.del(...stale);
  };

  it('requires an API key', async () => {
    await request(app.getHttpServer()).get('/api/v1/analytics/summary').expect(401);
  });

  it('reports volume, 429 block rate, cache hit ratio and latency from persisted RequestLog rows', async () => {
    await setLimit(5);
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await request(app.getHttpServer()).get('/gateway/items/1').set('x-api-key', apiKey);
      statuses.push(r.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]); // 1 MISS + 4 HIT, then blocked
    await settle();

    await setLimit(100); // make room for the analytics call itself
    const res = await request(app.getHttpServer())
      .get('/api/v1/analytics/summary')
      .set('x-api-key', apiKey)
      .expect(200);

    expect(res.body).toMatchObject({
      windowHours: 24,
      totalRequests: 7,
      blockedRequests: 2,
      blockRate: 0.2857,
      cacheHits: 4,
      cacheHitRatio: 0.8, // 4 hits / 5 successful gateway GETs
    });
    expect(res.body.avgLatencyMs).toBeGreaterThanOrEqual(0);
    expect(res.body.p95LatencyMs).toBeGreaterThanOrEqual(0);

    const rows = await prisma.requestLog.findMany({ where: { tenantId } });
    expect(rows).toHaveLength(7); // the analytics call itself is not logged
    expect(rows.every((r) => r.path === '/gateway/items/1' && r.method === 'GET')).toBe(true);
  });

  it('validates the window parameter', async () => {
    await request(app.getHttpServer()).get('/api/v1/analytics/summary?hours=0').set('x-api-key', apiKey).expect(400);
    await request(app.getHttpServer()).get('/api/v1/analytics/summary?hours=abc').set('x-api-key', apiKey).expect(400);
  });

  it('scopes results to the calling tenant', async () => {
    const other = await request(app.getHttpServer())
      .post('/api/v1/tenants')
      .send({ name: 'Other', email: `other-${Date.now()}@example.com`, upstreamUrl: 'http://127.0.0.1:1' })
      .expect(201);
    const res = await request(app.getHttpServer())
      .get('/api/v1/analytics/summary')
      .set('x-api-key', other.body.apiKey)
      .expect(200);
    expect(res.body.totalRequests).toBe(0);
    await prisma.tenant.delete({ where: { id: other.body.tenantId } });
  });
});
