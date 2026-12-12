import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/** host:port/db of DATABASE_URL, never the credentials. */
function describeDatabaseTarget(): string {
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    return '(DATABASE_URL missing or invalid)';
  }
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit(): Promise<void> {
    const target = describeDatabaseTarget();
    try {
      await this.$connect();
      this.logger.log(`Connected to PostgreSQL at ${target}`);
    } catch (err) {
      this.logger.error(
        `Cannot connect to PostgreSQL at ${target}. Check DATABASE_URL in .env (local Docker uses port 5433), ` +
          `that "docker compose up -d" is running, and that no DATABASE_URL is set in your shell environment ` +
          `(shell variables override .env).`,
      );
      throw err;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}
