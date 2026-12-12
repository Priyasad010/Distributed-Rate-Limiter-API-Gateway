import { All, Controller, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthenticatedTenant } from '../auth/auth.types';
import { ProxyService } from './proxy.service';

const PREFIX = '/gateway';

@ApiTags('gateway')
@ApiSecurity('api-key')
@Controller('gateway')
export class ProxyController {
  constructor(private readonly proxy: ProxyService) {}

  @All('*path')
  @ApiParam({
    name: 'path',
    required: true,
    type: String,
    example: 'posts/1',
    description: 'Path on the tenant upstream, without a leading slash. Query strings are forwarded as-is.',
  })
  @ApiOperation({
    summary: 'Reverse-proxy to the tenant upstream (any method). GET responses are cached in Redis.',
    description: 'Send `x-api-key`. Response headers: `X-Cache: HIT|MISS|BYPASS`, `X-RateLimit-*`.',
  })
  async handle(@Req() req: Request & { tenant?: AuthenticatedTenant }, @Res() res: Response): Promise<void> {
    const tenant = req.tenant as AuthenticatedTenant; // guaranteed by the global AuthGuard
    const result = await this.proxy.forward(tenant, {
      method: req.method,
      upstreamPath: this.normalizePath(req.originalUrl.slice(PREFIX.length)),
      headers: req.headers,
      body: this.serializeBody(req),
    });

    res.locals.cacheHit = result.cache === 'HIT'; // consumed by the telemetry interceptor (Phase 5)
    res.status(result.status);
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.setHeader('X-Cache', result.cache);
    // Every call must reach the gateway so it is counted against the quota; the Redis cache
    // (not the client's HTTP cache) is what serves repeats.
    res.setHeader('Cache-Control', 'no-store');
    res.end(result.body);
  }

  /**
   * Swagger UI encodes `/` as `%2F` inside a path parameter (`posts/1` -> `posts%2F1`).
   * Treat encoded slashes in the path (never the query string) as real separators.
   */
  private normalizePath(pathAndQuery: string): string {
    const queryStart = pathAndQuery.indexOf('?');
    const path = queryStart === -1 ? pathAndQuery : pathAndQuery.slice(0, queryStart);
    const query = queryStart === -1 ? '' : pathAndQuery.slice(queryStart);
    return path.replace(/%2f/gi, '/') + query;
  }

  /** Re-serialises bodies already parsed by Nest's JSON / urlencoded parsers. */
  private serializeBody(req: Request): string | undefined {
    if (req.method === 'GET' || req.method === 'HEAD' || req.body === undefined) return undefined;
    if (req.is('json')) return JSON.stringify(req.body);
    if (req.is('application/x-www-form-urlencoded')) {
      return new URLSearchParams(req.body as Record<string, string>).toString();
    }
    return undefined;
  }
}
