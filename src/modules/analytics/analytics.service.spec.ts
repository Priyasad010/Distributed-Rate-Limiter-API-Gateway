import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { AnalyticsService } from './analytics.service';
import { TelemetryService } from './telemetry.service';

function setup(row?: object) {
  const flush = jest.fn(async () => undefined);
  const queryRaw = jest.fn(async () => (row ? [row] : []));
  const service = new AnalyticsService(
    { $queryRaw: queryRaw } as unknown as PrismaService,
    { flush } as unknown as TelemetryService,
  );
  return { service, flush, queryRaw };
}

describe('AnalyticsService', () => {
  it('flushes buffered telemetry first, then derives rates from the SQL aggregates', async () => {
    const { service, flush } = setup({ total: 12, blocked: 2, cacheable: 10, hits: 8, avg: 12.3456, p95: 40.1 });
    const res = await service.summary('t1', 6);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({
      windowHours: 6,
      totalRequests: 12,
      blockedRequests: 2,
      blockRate: 0.1667,
      cacheHits: 8,
      cacheHitRatio: 0.8,
      avgLatencyMs: 12.35,
      p95LatencyMs: 40.1,
    });
    expect(new Date(res.to).getTime() - new Date(res.from).getTime()).toBe(6 * 3_600_000);
  });

  it('returns zeros (no divide-by-zero) when there is no traffic', async () => {
    const { service } = setup({ total: 0, blocked: 0, cacheable: 0, hits: 0, avg: 0, p95: 0 });
    expect(await service.summary('t1')).toMatchObject({ totalRequests: 0, blockRate: 0, cacheHitRatio: 0, windowHours: 24 });
    const empty = setup();
    expect((await empty.service.summary('t1')).totalRequests).toBe(0);
  });
});
