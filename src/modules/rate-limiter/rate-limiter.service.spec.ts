import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RateLimiterService } from './rate-limiter.service';

function setup(opts: { cached?: string | null; row?: unknown; scriptResult?: number[] } = {}) {
  const tokenBucket = jest.fn(async () => opts.scriptResult ?? [1, 9, 0, 6000]);
  const slidingWindow = jest.fn(async () => opts.scriptResult ?? [1, 4, 0, 60000]);
  const client = {
    get: jest.fn(async () => opts.cached ?? null),
    set: jest.fn(async () => 'OK'),
    tokenBucket,
    slidingWindow,
  };
  const findUnique = jest.fn(async () => opts.row ?? null);
  const service = new RateLimiterService(
    { client } as unknown as RedisService,
    { rateLimitPolicy: { findUnique } } as unknown as PrismaService,
  );
  return { service, client, findUnique };
}

describe('RateLimiterService', () => {
  it('uses the cached policy without hitting PostgreSQL', async () => {
    const policy = { algorithm: 'SLIDING_WINDOW', maxRequests: 5, windowSeconds: 30 };
    const { service, findUnique } = setup({ cached: JSON.stringify(policy) });
    await expect(service.getPolicy({ id: 't1', tier: 'FREE' })).resolves.toEqual(policy);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('loads the policy from PostgreSQL on a miss and caches it for 5 minutes', async () => {
    const row = { algorithm: 'TOKEN_BUCKET', maxRequests: 20, windowSeconds: 60 };
    const { service, client } = setup({ row });
    await service.getPolicy({ id: 't1', tier: 'FREE' });
    expect(client.set).toHaveBeenCalledWith('policy:t1', JSON.stringify(row), 'EX', 300);
  });

  it('falls back to tier defaults when a tenant has no policy row', async () => {
    const { service } = setup();
    expect(await service.getPolicy({ id: 't1', tier: 'PRO' })).toEqual({
      algorithm: 'TOKEN_BUCKET',
      maxRequests: 100,
      windowSeconds: 60,
    });
  });

  it('routes to the script matching the algorithm and maps its reply', async () => {
    const { service, client } = setup({ scriptResult: [0, 0, 5200, 60000] });
    const res = await service.check('t1', { algorithm: 'TOKEN_BUCKET', maxRequests: 10, windowSeconds: 60 }, 1_000_000);
    expect(client.tokenBucket).toHaveBeenCalledWith('rl:TOKEN_BUCKET:t1', 10, 60, 1_000_000);
    expect(res).toEqual({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetEpochSeconds: 1060,
      retryAfterSeconds: 6, // 5200 ms rounds up to 6 s
    });
    await service.check('t1', { algorithm: 'SLIDING_WINDOW', maxRequests: 5, windowSeconds: 60 });
    expect(client.slidingWindow).toHaveBeenCalledTimes(1);
  });
});
