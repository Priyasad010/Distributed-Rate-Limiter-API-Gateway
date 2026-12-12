import { EventEmitter } from 'events';
import { NextFunction, Request, Response } from 'express';
import { TelemetryService } from '../../modules/analytics/telemetry.service';
import { TelemetryMiddleware } from './telemetry.middleware';

function run(opts: { tenant?: object; url?: string; status?: number; cacheHit?: boolean; method?: string }) {
  const record = jest.fn();
  const middleware = new TelemetryMiddleware({ record } as unknown as TelemetryService);
  const req = { tenant: opts.tenant, originalUrl: opts.url ?? '/gateway/posts?token=secret', method: opts.method ?? 'GET' };
  const res = Object.assign(new EventEmitter(), { statusCode: opts.status ?? 200, locals: { cacheHit: opts.cacheHit } });
  const next = jest.fn();
  middleware.use(req as unknown as Request, res as unknown as Response, next as NextFunction);
  expect(next).toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled(); // nothing until the response is finished
  res.emit('finish');
  return record;
}

describe('TelemetryMiddleware', () => {
  it('records tenant, path (without the query string), status, latency and cache flag', () => {
    const record = run({ tenant: { id: 't1' }, cacheHit: true });
    expect(record).toHaveBeenCalledWith({
      tenantId: 't1', path: '/gateway/posts', method: 'GET', statusCode: 200,
      latencyMs: expect.any(Number), cacheHit: true,
    });
  });

  it('records requests rejected with 429 (the reason this is not an interceptor)', () => {
    const record = run({ tenant: { id: 't1' }, status: 429 });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 429, cacheHit: false }));
  });

  it('skips unauthenticated requests and the analytics endpoints', () => {
    expect(run({ tenant: undefined })).not.toHaveBeenCalled();
    expect(run({ tenant: { id: 't1' }, url: '/api/v1/analytics/summary?hours=2' })).not.toHaveBeenCalled();
  });
});
