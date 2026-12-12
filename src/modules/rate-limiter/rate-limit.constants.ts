import { Algorithm, Tier } from '@prisma/client';

export interface PolicyConfig {
  algorithm: Algorithm;
  maxRequests: number;
  windowSeconds: number;
}

/** Default quotas per tier (requests per window). */
export const TIER_DEFAULTS: Record<Tier, { maxRequests: number; windowSeconds: number }> = {
  FREE: { maxRequests: 10, windowSeconds: 60 },
  PRO: { maxRequests: 100, windowSeconds: 60 },
};

export const POLICY_CACHE_TTL_SECONDS = 300;
export const policyCacheKey = (tenantId: string): string => `policy:${tenantId}`;
export const rateLimitKey = (tenantId: string, algorithm: Algorithm): string =>
  `rl:${algorithm}:${tenantId}`;
