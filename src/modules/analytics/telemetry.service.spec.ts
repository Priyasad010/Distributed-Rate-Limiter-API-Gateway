import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { TelemetryService } from './telemetry.service';

const entry = (statusCode = 200) => ({
  tenantId: 't1', path: '/gateway/x', method: 'GET', statusCode, latencyMs: 5, cacheHit: false,
});

function setup(cfg: Record<string, number> = {}) {
  const createMany = jest.fn(async (_args: { data: unknown[] }) => ({ count: 0 }));
  const config = { get: (k: string, d: unknown) => cfg[k] ?? d } as unknown as ConfigService;
  const service = new TelemetryService({ requestLog: { createMany } } as unknown as PrismaService, config);
  return { service, createMany };
}

describe('TelemetryService', () => {
  afterEach(() => jest.useRealTimers());

  it('buffers in memory and writes one batched createMany on flush', async () => {
    const { service, createMany } = setup();
    service.record(entry());
    service.record(entry(429));
    expect(createMany).not.toHaveBeenCalled(); // request path never waits on the database
    await service.flush();
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].data).toHaveLength(2);
    expect(service.pending).toBe(0);
  });

  it('flushes automatically once the batch size is reached', async () => {
    const { service, createMany } = setup({ TELEMETRY_BATCH_SIZE: 3 });
    for (let i = 0; i < 3; i++) service.record(entry());
    await service.flush(); // joins the in-flight automatic flush
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].data).toHaveLength(3);
  });

  it('flushes on the interval and stops its timer on destroy (with a final flush)', async () => {
    jest.useFakeTimers();
    const { service, createMany } = setup({ TELEMETRY_FLUSH_INTERVAL_MS: 1000 });
    service.onModuleInit();
    service.record(entry());
    await jest.advanceTimersByTimeAsync(1000);
    expect(createMany).toHaveBeenCalledTimes(1);

    service.record(entry());
    await service.onModuleDestroy();
    expect(createMany).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(5000);
    expect(createMany).toHaveBeenCalledTimes(2);
  });

  it('re-queues a failed batch instead of losing it, and never throws', async () => {
    const { service, createMany } = setup();
    createMany.mockRejectedValueOnce(new Error('db down'));
    service.record(entry());
    await expect(service.flush()).resolves.toBeUndefined();
    expect(service.pending).toBe(1);
    await service.flush();
    expect(createMany).toHaveBeenCalledTimes(2);
    expect(service.pending).toBe(0);
  });

  it('never runs two flushes concurrently', async () => {
    const { service, createMany } = setup();
    let release!: () => void;
    createMany.mockImplementationOnce(() => new Promise((r) => (release = () => r({ count: 1 }))));
    service.record(entry());
    const first = service.flush();
    service.record(entry());
    const second = service.flush();
    expect(createMany).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(createMany).toHaveBeenCalledTimes(2);
  });
});
