export interface AuthenticatedTenant {
  id: string;
  name: string;
  tier: 'FREE' | 'PRO';
  upstreamUrl: string;
  apiKeyId: string;
}

/** Shape stored in Redis (5 min TTL). expiresAt is an ISO string or null. */
export interface CachedApiKey {
  tenant: AuthenticatedTenant;
  expiresAt: string | null;
}

export const API_KEY_CACHE_TTL_SECONDS = 300;
export const apiKeyCacheKey = (keyHash: string): string => `apikey:${keyHash}`;
