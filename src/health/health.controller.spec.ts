import { ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { HealthController } from './health.controller';

const make = (pg: boolean, rd: boolean) =>
  new HealthController(
    { isHealthy: async () => pg } as unknown as PrismaService,
    { isHealthy: async () => rd } as unknown as RedisService,
  );

describe('HealthController', () => {
  it('reports ok when postgres and redis are up', async () => {
    const res = await make(true, true).check();
    expect(res).toMatchObject({ status: 'ok', postgres: 'up', redis: 'up' });
  });

  it('throws 503 when a dependency is down', async () => {
    await expect(make(true, false).check()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(make(false, true).check()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
