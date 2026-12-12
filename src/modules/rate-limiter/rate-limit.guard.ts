import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthenticatedTenant } from '../auth/auth.types';
import { RateLimitResult, RateLimiterService } from './rate-limiter.service';

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(private readonly limiter: RateLimiterService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { tenant?: AuthenticatedTenant }>();
    // Public routes never get a tenant from AuthGuard, so they are not rate limited.
    if (!req.tenant) return true;

    let result: RateLimitResult;
    try {
      result = await this.limiter.consume(req.tenant);
    } catch (err) {
      // Fail open: a Redis outage should degrade throttling, not take the API down.
      this.logger.error(`Rate limiter unavailable, failing open: ${(err as Error).message}`);
      return true;
    }

    const res = http.getResponse<Response>();
    res.setHeader('X-RateLimit-Limit', result.limit);
    res.setHeader('X-RateLimit-Remaining', result.remaining);
    res.setHeader('X-RateLimit-Reset', result.resetEpochSeconds);

    if (!result.allowed) {
      res.setHeader('Retry-After', result.retryAfterSeconds);
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Rate limit exceeded',
          retryAfterSeconds: result.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}
