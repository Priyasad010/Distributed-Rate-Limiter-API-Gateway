import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { TelemetryService } from './telemetry.service';

interface SummaryRow {
  total: number;
  blocked: number;
  cacheable: number;
  hits: number;
  avg: number;
  p95: number;
}

export interface AnalyticsSummary {
  windowHours: number;
  from: string;
  to: string;
  totalRequests: number;
  blockedRequests: number;
  /** blockedRequests / totalRequests (0-1) */
  blockRate: number;
  cacheHits: number;
  /** cacheHits / successful gateway GETs (0-1) */
  cacheHitRatio: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

const round = (n: number, digits: number): number => Number(n.toFixed(digits));

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telemetry: TelemetryService,
  ) {}

  async summary(tenantId: string, hours = 24): Promise<AnalyticsSummary> {
    // Read-your-writes: persist this instance's buffered rows before aggregating.
    await this.telemetry.flush();

    const to = new Date();
    const from = new Date(to.getTime() - hours * 3_600_000);

    // One pass in SQL. "Cacheable" = successful gateway GETs, the only requests that consult the cache.
    const [row] = await this.prisma.$queryRaw<SummaryRow[]>`
      SELECT
        COUNT(*)::int                                                                       AS total,
        (COUNT(*) FILTER (WHERE "statusCode" = 429))::int                                   AS blocked,
        (COUNT(*) FILTER (WHERE method = 'GET' AND path LIKE '/gateway/%' AND "statusCode" < 400))::int AS cacheable,
        (COUNT(*) FILTER (WHERE "cacheHit"))::int                                           AS hits,
        COALESCE(AVG("latencyMs"), 0)::float8                                               AS avg,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY "latencyMs"), 0)::float8      AS p95
      FROM "RequestLog"
      WHERE "tenantId" = ${tenantId} AND "timestamp" >= ${from}`;

    const r: SummaryRow = row ?? { total: 0, blocked: 0, cacheable: 0, hits: 0, avg: 0, p95: 0 };
    return {
      windowHours: hours,
      from: from.toISOString(),
      to: to.toISOString(),
      totalRequests: r.total,
      blockedRequests: r.blocked,
      blockRate: r.total ? round(r.blocked / r.total, 4) : 0,
      cacheHits: r.hits,
      cacheHitRatio: r.cacheable ? round(r.hits / r.cacheable, 4) : 0,
      avgLatencyMs: round(r.avg, 2),
      p95LatencyMs: round(r.p95, 2),
    };
  }
}
