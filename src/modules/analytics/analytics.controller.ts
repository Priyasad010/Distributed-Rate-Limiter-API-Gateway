import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { AuthenticatedTenant } from '../auth/auth.types';
import { AnalyticsService } from './analytics.service';
import { SummaryQueryDto } from './dto/summary-query.dto';

@ApiTags('analytics')
@ApiSecurity('api-key')
@Controller('api/v1/analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('summary')
  @ApiOperation({
    summary: 'Usage summary for the calling tenant',
    description:
      'Total requests, blocked (429) count and rate, cache hit ratio (over successful gateway GETs), average and p95 latency.',
  })
  summary(@CurrentTenant() tenant: AuthenticatedTenant, @Query() query: SummaryQueryDto) {
    return this.analytics.summary(tenant.id, query.hours);
  }
}
