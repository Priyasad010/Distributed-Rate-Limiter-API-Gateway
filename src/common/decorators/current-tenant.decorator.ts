import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { AuthenticatedTenant } from '../../modules/auth/auth.types';

export const CurrentTenant = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedTenant | undefined =>
    ctx.switchToHttp().getRequest<Request & { tenant?: AuthenticatedTenant }>().tenant,
);
