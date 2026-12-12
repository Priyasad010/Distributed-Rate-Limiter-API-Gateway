import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { TelemetryService } from './telemetry.service';

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, TelemetryService],
  exports: [TelemetryService],
})
export class AnalyticsModule {}
