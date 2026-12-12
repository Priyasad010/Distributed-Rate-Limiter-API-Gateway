import { Body, Controller, HttpCode, Patch, Post } from '@nestjs/common';
import { ApiCreatedResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AuthenticatedTenant } from '../auth/auth.types';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdatePolicyDto } from './dto/update-policy.dto';
import { TenantsService } from './tenants.service';

@ApiTags('tenants')
@Controller('api/v1/tenants')
export class TenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Public()
  @Post()
  @ApiOperation({ summary: 'Register a tenant; returns the raw API key once' })
  @ApiCreatedResponse({ description: 'Tenant created' })
  create(@Body() dto: CreateTenantDto) {
    return this.tenants.create(dto);
  }

  @Patch('policy')
  @HttpCode(200)
  @ApiSecurity('api-key')
  @ApiOperation({ summary: 'Update rate-limit algorithm and quota for the calling tenant' })
  updatePolicy(@CurrentTenant() tenant: AuthenticatedTenant, @Body() dto: UpdatePolicyDto) {
    return this.tenants.updatePolicy(tenant.id, dto);
  }
}
