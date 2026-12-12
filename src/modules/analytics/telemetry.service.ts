import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';

export interface RequestLogEntry {
  tenantId: string;
  path: string;
  method: string;
  statusCode: number;
  latencyMs: number;
  cacheHit: boolean;
  timestamp: Date;
}

/** Hard cap so a long database outage cannot grow the buffer without bound (oldest entries are dropped). */
const MAX_BUFFERED = 10_000;

/**
 * Write-behind buffer for RequestLog rows. Request handling only does an in-memory push;
 * rows are persisted in batches (createMany) on an interval, when the batch is full, and on shutdown.
 */
@Injectable()
export class TelemetryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryService.name);
  private buffer: RequestLogEntry[] = [];
  private timer?: NodeJS.Timeout;
  private inflight?: Promise<void>;
  private readonly intervalMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.intervalMs = Number(config.get('TELEMETRY_FLUSH_INTERVAL_MS', 5000));
    this.batchSize = Number(config.get('TELEMETRY_BATCH_SIZE', 100));
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref(); // never keep the process alive just for telemetry
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  /** Synchronous and allocation-light: safe to call on the request path. */
  record(entry: Omit<RequestLogEntry, 'timestamp'>): void {
    this.buffer.push({ ...entry, timestamp: new Date() });
    if (this.buffer.length > MAX_BUFFERED) this.buffer.splice(0, this.buffer.length - MAX_BUFFERED);
    if (this.buffer.length >= this.batchSize) void this.flush();
  }

  get pending(): number {
    return this.buffer.length;
  }

  /** Persists everything buffered so far. Never throws; failed batches are re-queued. */
  async flush(): Promise<void> {
    if (this.inflight) await this.inflight;
    if (this.buffer.length === 0) return;
    this.inflight = this.persist().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async persist(): Promise<void> {
    const batch = this.buffer;
    this.buffer = [];
    try {
      await this.prisma.requestLog.createMany({ data: batch });
    } catch (err) {
      this.logger.error(`Failed to persist ${batch.length} request logs, re-queueing: ${(err as Error).message}`);
      this.buffer = batch.concat(this.buffer).slice(-MAX_BUFFERED);
    }
  }
}
