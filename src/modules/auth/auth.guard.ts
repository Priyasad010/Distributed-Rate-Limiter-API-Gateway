import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { ApiKeyService } from './api-key.service';
import {
  API_KEY_CACHE_TTL_SECONDS,
  AuthenticatedTenant,
  CachedApiKey,
  apiKeyCacheKey,
} from './auth.types';

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly apiKeys: ApiKeyService,
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request & { tenant?: AuthenticatedTenant }>();
    const rawKey = request.headers['x-api-key'];
    if (typeof rawKey !== 'string' || rawKey.length === 0) {
      throw new UnauthorizedException('Missing x-api-key header');
    }

    const keyHash = this.apiKeys.hash(rawKey);
    const entry = (await this.fromCache(keyHash)) ?? (await this.fromDatabase(keyHash));
    if (!entry) throw new UnauthorizedException('Invalid API key');
    if (entry.expiresAt && new Date(entry.expiresAt).getTime() <= Date.now()) {
      throw new UnauthorizedException('API key expired');
    }

    request.tenant = entry.tenant;
    return true;
  }

  /** Cache-aside read. Redis failures degrade to a database lookup. */
  private async fromCache(keyHash: string): Promise<CachedApiKey | null> {
    try {
      const cached = await this.redis.client.get(apiKeyCacheKey(keyHash));
      return cached ? (JSON.parse(cached) as CachedApiKey) : null;
    } catch (err) {
      this.logger.warn(`API key cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private async fromDatabase(keyHash: string): Promise<CachedApiKey | null> {
    const key = await this.prisma.apiKey.findUnique({
      where: { keyHash },
      include: { tenant: true },
    });
    if (!key || !key.isActive) return null;

    const entry: CachedApiKey = {
      expiresAt: key.expiresAt ? key.expiresAt.toISOString() : null,
      tenant: {
        id: key.tenant.id,
        name: key.tenant.name,
        tier: key.tenant.tier,
        upstreamUrl: key.tenant.upstreamUrl,
        apiKeyId: key.id,
      },
    };
    try {
      await this.redis.client.set(
        apiKeyCacheKey(keyHash),
        JSON.stringify(entry),
        'EX',
        API_KEY_CACHE_TTL_SECONDS,
      );
    } catch (err) {
      this.logger.warn(`API key cache write failed: ${(err as Error).message}`);
    }
    return entry;
  }
}
