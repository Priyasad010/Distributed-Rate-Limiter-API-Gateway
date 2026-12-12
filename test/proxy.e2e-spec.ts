/**
 * Full pipeline: AuthGuard -> RateLimitGuard -> Proxy + cache, against a real Redis
 * and a throwaway local upstream HTTP server.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';

const RAW_KEY = 'gw_live_proxy_e2e_key';
const HASH = createHash('sha256').update(RAW_KEY).digest('hex');

describe('Gateway proxy + cache (e2e, real Redis)', () => {
  let app: INestApplication;
  let redis: RedisService;
  let upstream: Server;
  let upstreamHits = 0;
  let lastUpstreamHeaders: Record<string, unknown> = {};
  const tenantId = randomUUID();
  let upstreamUrl = '';

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      upstreamHits++;
      lastUpstreamHeaders = req.headers;
      if (req.url === '/slow') return void setTimeout(() => res.end('late'), 1500);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const fakePrisma = {
      isHealthy: async () => true,
      requestLog: { createMany: async () => ({ count: 0 }) },
      apiKey: {
        findUnique: async ({ where }: { where: { keyHash: string } }) =>
          where.keyHash === HASH
            ? { id: 'k1', isActive: true, expiresAt: null, tenant: { id: tenantId, name: 'T', tier: 'FREE', upstreamUrl } }
            : null,
      },
      rateLimitPolicy: {
        findUnique: async () => ({ algorithm: 'TOKEN_BUCKET', maxRequests: 12, windowSeconds: 60 }),
      },
    };
    process.env.UPSTREAM_TIMEOUT_MS = '500';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    redis = app.get(RedisService);
  });

  afterAll(async () => {
    const keys = await redis.client.keys(`*${tenantId}*`);
    if (keys.length) await redis.client.del(...keys);
    await redis.client.del(`apikey:${HASH}`);
    await app.close();
    await new Promise((r) => upstream.close(r));
  });

  beforeEach(async () => {
    upstreamHits = 0;
    const keys = await redis.client.keys(`*${tenantId}*`);
    if (keys.length) await redis.client.del(...keys);
  });

  const get = (path: string) => request(app.getHttpServer()).get(path).set('x-api-key', RAW_KEY);

  it('requires an API key (401)', async () => {
    await request(app.getHttpServer()).get('/gateway/posts').expect(401);
    expect(upstreamHits).toBe(0);
  });

  it('proxies GET with the query string, then serves the repeat from Redis (X-Cache MISS -> HIT)', async () => {
    const first = await get('/gateway/posts?limit=2').expect(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(first.body).toMatchObject({ url: '/posts?limit=2', method: 'GET' });

    const second = await get('/gateway/posts?limit=2').expect(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.headers['cache-control']).toBe('no-store'); // browsers must not skip the gateway
    expect(second.body).toEqual(first.body);
    expect(upstreamHits).toBe(1);

    const other = await get('/gateway/posts?limit=3').expect(200);
    expect(other.headers['x-cache']).toBe('MISS');
    expect(upstreamHits).toBe(2);
  });

  it('treats %2F in the path as a slash (Swagger UI encodes path parameters)', async () => {
    const res = await get('/gateway/posts%2F1?x=a%2Fb').expect(200);
    expect(res.body.url).toBe('/posts/1?x=a%2Fb');
  });

  it('keeps rate-limit headers on proxied responses, including cache hits', async () => {
    const a = await get('/gateway/posts').expect(200);
    const b = await get('/gateway/posts').expect(200);
    expect(a.headers['x-ratelimit-limit']).toBe('12');
    expect(Number(b.headers['x-ratelimit-remaining'])).toBe(Number(a.headers['x-ratelimit-remaining']) - 1);
    expect(b.headers['x-cache']).toBe('HIT');
  });

  it('forwards POST bodies uncached and never leaks the gateway key upstream', async () => {
    const res = await request(app.getHttpServer())
      .post('/gateway/items')
      .set('x-api-key', RAW_KEY)
      .set('authorization', 'Bearer upstream-token')
      .send({ name: 'widget' })
      .expect(200);
    expect(res.headers['x-cache']).toBe('BYPASS');
    expect(res.body).toMatchObject({ method: 'POST', url: '/items' });
    expect(JSON.parse(res.body.body)).toEqual({ name: 'widget' });
    expect(lastUpstreamHeaders['x-api-key']).toBeUndefined();
    expect(lastUpstreamHeaders['authorization']).toBe('Bearer upstream-token');
  });

  it('returns 504 when the upstream is too slow', async () => {
    await get('/gateway/slow').expect(504);
  });

  it('applies the rate limit to gateway traffic: 12 allowed, then 429 + Retry-After', async () => {
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 13; i++) {
      last = await get('/gateway/posts');
      statuses.push(last.status);
    }
    expect(statuses).toEqual([...Array(12).fill(200), 429]);
    expect(last!.headers['retry-after']).toBeDefined();
    expect(last!.headers['x-cache']).toBeUndefined();
  });
});
