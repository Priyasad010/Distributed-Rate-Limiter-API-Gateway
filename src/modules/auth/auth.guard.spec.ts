import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { ApiKeyService } from './api-key.service';
import { AuthGuard } from './auth.guard';

const tenant = { id: 't1', name: 'Acme', tier: 'FREE' as const, upstreamUrl: 'http://x', apiKeyId: 'k1' };

function setup(opts: { isPublic?: boolean; cached?: string | null; dbKey?: unknown; redisDown?: boolean } = {}) {
  const store = new Map<string, string>();
  if (opts.cached) store.set('*', opts.cached);
  const redisClient = {
    get: jest.fn(async () => {
      if (opts.redisDown) throw new Error('down');
      return opts.cached ?? null;
    }),
    set: jest.fn(async (k: string, v: string) => void store.set(k, v)),
  };
  const prisma = { apiKey: { findUnique: jest.fn(async () => opts.dbKey ?? null) } };
  const reflector = { getAllAndOverride: jest.fn(() => opts.isPublic ?? false) } as unknown as Reflector;
  const guard = new AuthGuard(
    reflector,
    new ApiKeyService(),
    { client: redisClient } as unknown as RedisService,
    prisma as unknown as PrismaService,
  );
  const request: { headers: Record<string, string>; tenant?: unknown } = { headers: {} };
  const ctx = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, ctx, request, redisClient, prisma };
}

const dbKey = (over: Record<string, unknown> = {}) => ({
  id: 'k1',
  isActive: true,
  expiresAt: null,
  tenant: { id: 't1', name: 'Acme', tier: 'FREE', upstreamUrl: 'http://x' },
  ...over,
});

describe('AuthGuard', () => {
  it('lets @Public() routes through without a key', async () => {
    const { guard, ctx } = setup({ isPublic: true });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('rejects a missing header', async () => {
    const { guard, ctx } = setup();
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('serves a cache hit without touching PostgreSQL', async () => {
    const { guard, ctx, request, prisma } = setup({
      cached: JSON.stringify({ tenant, expiresAt: null }),
    });
    request.headers['x-api-key'] = 'gw_live_abc';
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.tenant).toEqual(tenant);
    expect(prisma.apiKey.findUnique).not.toHaveBeenCalled();
  });

  it('falls back to PostgreSQL on a miss and caches for 5 minutes under the hash', async () => {
    const { guard, ctx, request, prisma, redisClient } = setup({ dbKey: dbKey() });
    request.headers['x-api-key'] = 'gw_live_abc';
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    const hash = new ApiKeyService().hash('gw_live_abc');
    expect(prisma.apiKey.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyHash: hash } }),
    );
    expect(redisClient.set).toHaveBeenCalledWith(`apikey:${hash}`, expect.any(String), 'EX', 300);
  });

  it('rejects unknown, inactive and expired keys', async () => {
    for (const row of [null, dbKey({ isActive: false }), dbKey({ expiresAt: new Date(Date.now() - 1000) })]) {
      const { guard, ctx, request } = setup({ dbKey: row });
      request.headers['x-api-key'] = 'gw_live_abc';
      await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('still authenticates via PostgreSQL when Redis is down', async () => {
    const { guard, ctx, request } = setup({ dbKey: dbKey(), redisDown: true });
    request.headers['x-api-key'] = 'gw_live_abc';
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});
