import { ExecutionContext, HttpException } from '@nestjs/common';
import { RateLimitGuard } from './rate-limit.guard';
import { RateLimitResult, RateLimiterService } from './rate-limiter.service';

const result = (over: Partial<RateLimitResult> = {}): RateLimitResult => ({
  allowed: true,
  limit: 10,
  remaining: 9,
  resetEpochSeconds: 1_900_000_000,
  retryAfterSeconds: 0,
  ...over,
});

function setup(consume: () => Promise<RateLimitResult>, tenant: unknown = { id: 't1', tier: 'FREE' }) {
  const headers: Record<string, unknown> = {};
  const res = { setHeader: (k: string, v: unknown) => void (headers[k] = v) };
  const ctx = {
    switchToHttp: () => ({ getRequest: () => ({ tenant: tenant ?? undefined }), getResponse: () => res }),
  } as unknown as ExecutionContext;
  const guard = new RateLimitGuard({ consume: jest.fn(consume) } as unknown as RateLimiterService);
  return { guard, ctx, headers };
}

describe('RateLimitGuard', () => {
  it('injects X-RateLimit-* headers when allowed', async () => {
    const { guard, ctx, headers } = setup(async () => result());
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(headers).toEqual({
      'X-RateLimit-Limit': 10,
      'X-RateLimit-Remaining': 9,
      'X-RateLimit-Reset': 1_900_000_000,
    });
  });

  it('throws 429 with Retry-After when the quota is exhausted', async () => {
    const { guard, ctx, headers } = setup(async () =>
      result({ allowed: false, remaining: 0, retryAfterSeconds: 6 }),
    );
    const err = await guard.canActivate(ctx).catch((e: HttpException) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(headers['Retry-After']).toBe(6);
    expect(headers['X-RateLimit-Remaining']).toBe(0);
  });

  it('skips public routes (no tenant on the request)', async () => {
    const { guard, ctx, headers } = setup(async () => result(), null);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(headers).toEqual({});
  });

  it('fails open when the limiter throws (Redis outage)', async () => {
    const { guard, ctx } = setup(async () => {
      throw new Error('redis down');
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});
