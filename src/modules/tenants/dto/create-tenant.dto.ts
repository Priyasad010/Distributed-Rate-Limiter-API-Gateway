import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Tier } from '@prisma/client';
import { IsEmail, IsEnum, IsOptional, IsString, IsUrl, Length } from 'class-validator';

export class CreateTenantDto {
  @ApiProperty({ example: 'Acme Corp' })
  @IsString()
  @Length(2, 100)
  name!: string;

  @ApiProperty({ example: 'dev@acme.io' })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: 'https://jsonplaceholder.typicode.com', description: 'Upstream base URL' })
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'], require_tld: false })
  upstreamUrl!: string;

  @ApiPropertyOptional({ enum: Tier, default: Tier.FREE })
  @IsOptional()
  @IsEnum(Tier)
  tier?: Tier;
}
