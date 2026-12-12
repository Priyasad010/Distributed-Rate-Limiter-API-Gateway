import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma, Tier } from '@prisma/client';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { ApiKeyService } from '../auth/api-key.service';
import { TIER_DEFAULTS, policyCacheKey } from '../rate-limiter/rate-limit.constants';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdatePolicyDto } from './dto/update-policy.dto';

@Injectable()
export class TenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly apiKeys: ApiKeyService,
  ) {}

  async create(dto: CreateTenantDto) {
    const tier = dto.tier ?? Tier.FREE;
    const key = this.apiKeys.generate();
    const defaults = TIER_DEFAULTS[tier];

    try {
      const tenant = await this.prisma.tenant.create({
        data: {
          name: dto.name,
          email: dto.email,
          tier,
          upstreamUrl: dto.upstreamUrl,
          policy: { create: { algorithm: 'TOKEN_BUCKET', ...defaults } },
          apiKeys: { create: { keyHash: key.hash, prefix: key.prefix } },
        },
        include: { policy: true },
      });

      return {
        tenantId: tenant.id,
        name: tenant.name,
        tier: tenant.tier,
        policy: {
          algorithm: tenant.policy?.algorithm,
          maxRequests: tenant.policy?.maxRequests,
          windowSeconds: tenant.policy?.windowSeconds,
        },
        apiKey: key.raw, // shown exactly once
        warning: 'Store this API key now. It cannot be retrieved again.',
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A tenant with this email already exists');
      }
      throw err;
    }
  }

  async updatePolicy(tenantId: string, dto: UpdatePolicyDto) {
    const policy = await this.prisma.rateLimitPolicy.update({
      where: { tenantId },
      data: dto,
    });
    // Rate-limiter reads policies through this cache key (Phase 3); drop it so changes apply immediately.
    await this.redis.client.del(policyCacheKey(tenantId));
    return {
      algorithm: policy.algorithm,
      maxRequests: policy.maxRequests,
      windowSeconds: policy.windowSeconds,
    };
  }
}
