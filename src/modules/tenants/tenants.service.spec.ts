import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { ApiKeyService } from '../auth/api-key.service';
import { TenantsService } from './tenants.service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CreateArgs = { data: any };

function setup(createImpl?: (args: CreateArgs) => Promise<unknown>) {
  const create: jest.Mock<Promise<unknown>, [CreateArgs]> = jest.fn(
    createImpl ??
      (async (args: CreateArgs) => ({
        id: 't1',
        name: args.data.name,
        tier: args.data.tier,
        policy: { algorithm: 'TOKEN_BUCKET', ...(args.data.tier === 'PRO' ? { maxRequests: 100 } : { maxRequests: 10 }), windowSeconds: 60 },
      })),
  );
  const update = jest.fn(async (args: { data: object }) => ({
    algorithm: 'SLIDING_WINDOW',
    maxRequests: 5,
    windowSeconds: 30,
    ...args.data,
  }));
  const del = jest.fn(async () => 1);
  const service = new TenantsService(
    { tenant: { create }, rateLimitPolicy: { update } } as unknown as PrismaService,
    { client: { del } } as unknown as RedisService,
    new ApiKeyService(),
  );
  return { service, create, update, del };
}

describe('TenantsService', () => {
  const dto = { name: 'Acme', email: 'a@b.io', upstreamUrl: 'http://up' };

  it('creates a FREE tenant with a 10 req/min default and returns the raw key once', async () => {
    const { service, create } = setup();
    const res = await service.create(dto);
    expect(res.apiKey.startsWith('gw_live_')).toBe(true);
    expect(res.policy.maxRequests).toBe(10);
    const data = create.mock.calls[0][0].data;
    expect(data.apiKeys.create.keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(data)).not.toContain(res.apiKey);
  });

  it('applies the PRO default quota of 100 req/min', async () => {
    const { service, create } = setup();
    await service.create({ ...dto, tier: 'PRO' });
    expect(create.mock.calls[0][0].data.policy.create).toMatchObject({ maxRequests: 100, windowSeconds: 60 });
  });

  it('maps a duplicate email to 409', async () => {
    const err = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
    const { service } = setup(async () => {
      throw err;
    });
    await expect(service.create(dto)).rejects.toBeInstanceOf(ConflictException);
  });

  it('updates the policy and invalidates the cached policy', async () => {
    const { service, update, del } = setup();
    const res = await service.updatePolicy('t1', { maxRequests: 50 });
    expect(update).toHaveBeenCalledWith({ where: { tenantId: 't1' }, data: { maxRequests: 50 } });
    expect(del).toHaveBeenCalledWith('policy:t1');
    expect(res.maxRequests).toBe(50);
  });
});
