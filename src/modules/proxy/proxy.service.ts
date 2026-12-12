import { BadGatewayException, BadRequestException, GatewayTimeoutException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthenticatedTenant } from '../auth/auth.types';

export type CacheStatus = 'HIT' | 'MISS' | 'BYPASS';

export interface ProxyRequest {
  method: string;
  /** Path + query after the `/gateway` prefix, e.g. `/posts?limit=5`. */
  upstreamPath: string;
  headers: Record<string, string | string[] | undefined>;
  body?: string;
}

export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  cache: CacheStatus;
}

interface CachedResponse {
  status: number;
  headers: Record<string, string>;
  body: string; // base64, so binary payloads survive JSON
}

/** Request headers that must never reach the upstream. */
const STRIP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding',
  'x-api-key', // the gateway credential is not for the upstream
]);
/** Response headers passed back to the client (allowlist keeps hop-by-hop and cookies out). */
const PASS_RESPONSE_HEADERS = ['content-type', 'etag', 'last-modified', 'content-language', 'cache-control', 'location'];
const MAX_CACHEABLE_BYTES = 1024 * 1024;

@Injectable()
export class ProxyService {
  private readonly logger = new Logger(ProxyService.name);
  private readonly ttlSeconds: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.ttlSeconds = Number(config.get('CACHE_TTL_SECONDS', 60));
    this.timeoutMs = Number(config.get('UPSTREAM_TIMEOUT_MS', 10000));
  }

  async forward(tenant: AuthenticatedTenant, req: ProxyRequest): Promise<ProxyResponse> {
    const target = this.buildTarget(tenant.upstreamUrl, req.upstreamPath);
    const isGet = req.method === 'GET';
    const forceRefresh = String(req.headers['cache-control'] ?? '').includes('no-cache');
    const cacheKey = isGet ? this.cacheKey(tenant.id, target, req.headers['authorization']) : null;

    if (cacheKey && !forceRefresh) {
      const hit = await this.readCache(cacheKey);
      if (hit) {
        return { status: hit.status, headers: hit.headers, body: Buffer.from(hit.body, 'base64'), cache: 'HIT' };
      }
    }

    const upstream = await this.callUpstream(target, req);
    if (cacheKey && this.isCacheable(upstream)) {
      await this.writeCache(cacheKey, upstream);
    }
    return { ...upstream, cache: isGet ? 'MISS' : 'BYPASS' };
  }

  /** Joins tenant base URL + request path and refuses anything that escapes the upstream origin. */
  private buildTarget(upstreamUrl: string, upstreamPath: string): URL {
    const base = new URL(upstreamUrl);
    const target = new URL(upstreamUrl.replace(/\/+$/, '') + upstreamPath);
    if (target.origin !== base.origin) throw new BadRequestException('Invalid gateway path');
    return target;
  }

  /** Key = tenant + method/URL (path + query) hash. Authorization is part of the key so one caller's data is never served to another. */
  private cacheKey(tenantId: string, target: URL, authorization: string | string[] | undefined): string {
    const auth = authorization ? String(authorization) : '';
    const hash = createHash('sha256').update(`GET ${target.href}\n${auth}`).digest('hex');
    return `cache:${tenantId}:${hash}`;
  }

  private isCacheable(res: Omit<ProxyResponse, 'cache'>): boolean {
    if (res.status < 200 || res.status >= 300) return false;
    if (res.body.length > MAX_CACHEABLE_BYTES) return false;
    return !/no-store|private/i.test(res.headers['cache-control'] ?? '');
  }

  private async callUpstream(target: URL, req: ProxyRequest): Promise<Omit<ProxyResponse, 'cache'>> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || STRIP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }

    let response: Response;
    try {
      response = await fetch(target, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
        redirect: 'manual', // never silently follow a redirect to an arbitrary host
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new GatewayTimeoutException(`Upstream did not respond within ${this.timeoutMs}ms`);
      }
      this.logger.warn(`Upstream request failed: ${(err as Error).message}`);
      throw new BadGatewayException('Upstream is unreachable');
    }

    const outHeaders: Record<string, string> = {};
    for (const name of PASS_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    const hasCookie = response.headers.has('set-cookie');
    const body = Buffer.from(await response.arrayBuffer());
    // A response that sets cookies is per-user: force it out of the cache.
    if (hasCookie) outHeaders['cache-control'] = 'private';
    return { status: response.status, headers: outHeaders, body };
  }

  /** Redis problems degrade to "no cache", never to a failed request. */
  private async readCache(key: string): Promise<CachedResponse | null> {
    try {
      const raw = await this.redis.client.get(key);
      return raw ? (JSON.parse(raw) as CachedResponse) : null;
    } catch (err) {
      this.logger.warn(`Cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private async writeCache(key: string, res: Omit<ProxyResponse, 'cache'>): Promise<void> {
    const entry: CachedResponse = { status: res.status, headers: res.headers, body: res.body.toString('base64') };
    try {
      await this.redis.client.set(key, JSON.stringify(entry), 'EX', this.ttlSeconds);
    } catch (err) {
      this.logger.warn(`Cache write failed: ${(err as Error).message}`);
    }
  }
}
