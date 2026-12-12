import { ApiPropertyOptional } from '@nestjs/swagger';
import { Algorithm } from '@prisma/client';
import { IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';

export class UpdatePolicyDto {
  @ApiPropertyOptional({ enum: Algorithm })
  @IsOptional()
  @IsEnum(Algorithm)
  algorithm?: Algorithm;

  @ApiPropertyOptional({ example: 100, minimum: 1, maximum: 100000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  maxRequests?: number;

  @ApiPropertyOptional({ example: 60, minimum: 1, maximum: 86400 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(86400)
  windowSeconds?: number;
}
