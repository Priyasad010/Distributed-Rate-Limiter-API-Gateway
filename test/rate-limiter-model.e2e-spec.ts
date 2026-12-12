/**
 * Differential test: the production Lua scripts (real Redis) vs. independent TypeScript models,
 * over thousands of pseudo-random request sequences. Any divergence prints the seed and step.
 */
import { Test } from '@nestjs/testing';
import { Algorithm } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';
import { RateLimiterService } from '../src/modules/rate-limiter/rate-limiter.service';
import { SlidingWindowModel, TokenBucketModel, mulberry32 } from './helpers/reference-models';

const T0 = 1_800_000_000_000;
const CONFIGS = [
  { maxRequests: 1, windowSeconds: 1 },
  { maxRequests: 3, windowSeconds: 10 },
  { maxRequests: 10, windowSeconds: 60 },
  { maxRequests: 100, windowSeconds: 60 },
  { maxRequests: 7, windowSeconds: 3 },
];
const SEEDS = [1, 2, 3, 4, 5, 6];
const STEPS = 150;

describe('Lua scripts vs reference models (differential, real Redis)', () => {
  let limiter: RateLimiterService;
  let redis: RedisService;
  const used: string[] = [];
  let close: () => Promise<void>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({ isHealthy: async () => true, requestLog: { createMany: async () => ({ count: 0 }) } })
      .compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    limiter = app.get(RateLimiterService);
    redis = app.get(RedisService);
    close = () => app.close();
  });

  afterAll(async () => {
    for (const id of used) {
      const keys = await redis.client.keys(`*${id}*`);
      if (keys.length) await redis.client.del(...keys);
    }
    await close();
  });

  /** Random inter-arrival gaps: bursts (0 ms), sub-second, around the refill period, and long idles. */
  const nextGap = (rand: () => number): number => {
    const r = rand();
    if (r < 0.35) return 0;
    if (r < 0.7) return Math.floor(rand() * 500);
    if (r < 0.9) return Math.floor(rand() * 8_000);
    return Math.floor(rand() * 90_000);
  };

  for (const algorithm of ['TOKEN_BUCKET', 'SLIDING_WINDOW'] as Algorithm[]) {
    it(`${algorithm} matches the model on ${SEEDS.length * CONFIGS.length} random sequences x ${STEPS} requests`, async () => {
      for (const cfg of CONFIGS) {
        for (const seed of SEEDS) {
          const tenantId = randomUUID();
          used.push(tenantId);
          const rand = mulberry32(seed * 7919 + cfg.maxRequests);
          const model =
            algorithm === 'TOKEN_BUCKET'
              ? new TokenBucketModel(cfg.maxRequests, cfg.windowSeconds)
              : new SlidingWindowModel(cfg.maxRequests, cfg.windowSeconds);

          let now = T0;
          for (let step = 0; step < STEPS; step++) {
            now += nextGap(rand);
            const expected = model.request(now);
            const actual = await limiter.check(tenantId, { algorithm, ...cfg }, now);
            const ctx = `${algorithm} cfg=${JSON.stringify(cfg)} seed=${seed} step=${step} t=+${now - T0}ms`;
            expect({ ctx, allowed: actual.allowed, remaining: actual.remaining }).toEqual({
              ctx,
              allowed: expected.allowed,
              remaining: expected.remaining,
            });
          }
        }
      }
    }, 120_000);
  }

  it('sanity: the models themselves enforce the quota (guards against a vacuous comparison)', () => {
    const tb = new TokenBucketModel(3, 30);
    expect([0, 0, 0, 0].map(() => tb.request(T0).allowed)).toEqual([true, true, true, false]);
    expect(tb.request(T0 + 10_000).allowed).toBe(true); // one token every 10 s
    const sw = new SlidingWindowModel(2, 10);
    expect([0, 1000, 2000].map((d) => sw.request(T0 + d).allowed)).toEqual([true, true, false]);
    expect(sw.request(T0 + 10_000).allowed).toBe(true); // oldest entry has just left the window
  });
});
