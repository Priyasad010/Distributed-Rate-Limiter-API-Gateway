import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { AuthenticatedTenant } from '../../modules/auth/auth.types';
import { TelemetryService } from '../../modules/analytics/telemetry.service';

const MAX_PATH_LENGTH = 2048;

/**
 * Records one RequestLog per authenticated request, including 429s.
 *
 * Why a middleware and not an interceptor: interceptors only run AFTER guards succeed, so a request
 * rejected by RateLimitGuard (429) would never be seen and the block rate would always read 0%.
 * Listening for the response `finish` event captures every outcome; `req.tenant` has been set by
 * AuthGuard by then. Unauthenticated requests have no tenant and are skipped.
 */
@Injectable()
export class TelemetryMiddleware implements NestMiddleware {
  constructor(private readonly telemetry: TelemetryService) {}

  use(req: Request & { tenant?: AuthenticatedTenant }, res: Response, next: NextFunction): void {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const tenant = req.tenant;
      if (!tenant) return;
      const path = req.originalUrl.split('?')[0] ?? '/'; // query strings can carry secrets: never store them
      if (path.startsWith('/api/v1/analytics')) return; // don't let dashboards skew their own numbers
      this.telemetry.record({
        tenantId: tenant.id,
        path: path.slice(0, MAX_PATH_LENGTH),
        method: req.method,
        statusCode: res.statusCode,
        latencyMs: Math.round(Number(process.hrtime.bigint() - start) / 1e6),
        cacheHit: res.locals.cacheHit === true,
      });
    });
    next();
  }
}
