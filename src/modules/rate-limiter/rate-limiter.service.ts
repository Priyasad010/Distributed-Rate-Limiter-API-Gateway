import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Algorithm } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthenticatedTenant } from '../auth/auth.types';
import {
  POLICY_CACHE_TTL_SECONDS,
  PolicyConfig,
  TIER_DEFAULTS,
  policyCacheKey,
  rateLimitKey,
} from './rate-limit.constants';
import { SLIDING_WINDOW_LUA } from './scripts/sliding-window.script';
import { TOKEN_BUCKET_LUA } from './scripts/token-bucket.script';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Unix epoch seconds at which the quota is fully restored. */
  resetEpochSeconds: number;
  /** Whole seconds to wait before retrying (0 when allowed). */
  retryAfterSeconds: number;
}

type ScriptCommands = {
  tokenBucket(key: string, ...args: (string | number)[]): Promise<number[]>;
  slidingWindow(key: string, ...args: (string | number)[]): Promise<number[]>;
};

@Injectable()
export class RateLimiterService implements OnModuleInit {
  private readonly logger = new Logger(RateLimiterService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    // defineCommand uses EVALSHA and transparently re-loads the script after a Redis restart.
    this.redis.client.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
    this.redis.client.defineCommand('slidingWindow', { numberOfKeys: 1, lua: SLIDING_WINDOW_LUA });
  }

  /** Consumes one request from the tenant's quota. `nowMs` is only for deterministic tests. */
  async consume(tenant: Pick<AuthenticatedTenant, 'id' | 'tier'>, nowMs = 0): Promise<RateLimitResult> {
    const policy = await this.getPolicy(tenant);
    return this.check(tenant.id, policy, nowMs);
  }

  async check(tenantId: string, policy: PolicyConfig, nowMs = 0): Promise<RateLimitResult> {
    const redis = this.redis.client as unknown as ScriptCommands;
    const key = rateLimitKey(tenantId, policy.algorithm);

    const [allowed, remaining, retryMs, resetMs] =
      policy.algorithm === Algorithm.SLIDING_WINDOW
        ? await redis.slidingWindow(key, policy.maxRequests, policy.windowSeconds, randomUUID(), nowMs)
        : await redis.tokenBucket(key, policy.maxRequests, policy.windowSeconds, nowMs);

    const base = nowMs > 0 ? nowMs : Date.now();
    return {
      allowed: allowed === 1,
      limit: policy.maxRequests,
      remaining: Math.max(0, remaining),
      resetEpochSeconds: Math.ceil((base + resetMs) / 1000),
      retryAfterSeconds: allowed === 1 ? 0 : Math.max(1, Math.ceil(retryMs / 1000)),
    };
  }

  /** Cache-aside policy lookup: Redis -> PostgreSQL -> tier defaults. */
  async getPolicy(tenant: Pick<AuthenticatedTenant, 'id' | 'tier'>): Promise<PolicyConfig> {
    const cacheKey = policyCacheKey(tenant.id);
    try {
      const cached = await this.redis.client.get(cacheKey);
      if (cached) return JSON.parse(cached) as PolicyConfig;
    } catch (err) {
      this.logger.warn(`Policy cache read failed: ${(err as Error).message}`);
    }

    const row = await this.prisma.rateLimitPolicy.findUnique({ where: { tenantId: tenant.id } });
    const policy: PolicyConfig = row
      ? { algorithm: row.algorithm, maxRequests: row.maxRequests, windowSeconds: row.windowSeconds }
      : { algorithm: Algorithm.TOKEN_BUCKET, ...TIER_DEFAULTS[tenant.tier] };

    try {
      await this.redis.client.set(cacheKey, JSON.stringify(policy), 'EX', POLICY_CACHE_TTL_SECONDS);
    } catch (err) {
      this.logger.warn(`Policy cache write failed: ${(err as Error).message}`);
    }
    return policy;
  }
}
