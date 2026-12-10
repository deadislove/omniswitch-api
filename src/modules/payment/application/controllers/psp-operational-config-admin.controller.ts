import { Controller, Get, Patch, Body, Param, Query, Req, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsIn, IsISO8601 } from 'class-validator';
import { JwtAuthGuard } from '../../../../shared/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../shared/guards/roles.guard';
import { Roles, UserRole } from '../../../../shared/decorators/roles.decorator';
import { PspOperationalConfigService } from '../services/psp-operational-config.service';
import { PspOperationalConfig, PspOperationalConfigStatus } from '../../domain/aggregates/psp-operational-config.aggregate';
import { PSPProvider } from '../../domain/aggregates/payment.aggregate';

const PSP_OPERATIONAL_CONFIG_STATUSES: PspOperationalConfigStatus[] = [
  'NOT_REQUESTED',
  'REQUESTED',
  'ENABLED',
  'DISABLED',
];

class ListPspOperationalConfigsQuery {
  @ApiPropertyOptional({ enum: ['STRIPE', 'ADYEN', 'PAYPAL', 'CHASE'] })
  @IsOptional()
  @IsString()
  pspProvider?: PSPProvider;
}

class UpsertPspOperationalConfigDto {
  @ApiPropertyOptional({ enum: PSP_OPERATIONAL_CONFIG_STATUSES })
  @IsOptional()
  @IsIn(PSP_OPERATIONAL_CONFIG_STATUSES)
  status?: PspOperationalConfigStatus;

  @ApiPropertyOptional({ example: 'Adyen account manager: Jane Doe, ticket #12345' })
  @IsOptional()
  @IsString()
  contactReference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional({ description: 'ISO 8601 — when this status was last actually confirmed with the PSP, beyond just recorded here.' })
  @IsOptional()
  @IsISO8601()
  lastVerifiedAt?: string;
}

class PspOperationalConfigDto {
  @ApiProperty({ example: 'ADYEN' })
  pspProvider: string;

  @ApiProperty({ example: 'ACCOUNT_UPDATER_REAL_TIME' })
  feature: string;

  @ApiProperty({ enum: PSP_OPERATIONAL_CONFIG_STATUSES })
  status: PspOperationalConfigStatus;

  @ApiPropertyOptional()
  contactReference?: string;

  @ApiPropertyOptional()
  notes?: string;

  @ApiPropertyOptional()
  lastVerifiedAt?: string;

  @ApiPropertyOptional()
  updatedBy?: string;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

function toDto(config: PspOperationalConfig): PspOperationalConfigDto {
  return {
    pspProvider: config.pspProvider,
    feature: config.feature,
    status: config.status,
    contactReference: config.contactReference,
    notes: config.notes,
    lastVerifiedAt: config.lastVerifiedAt?.toISOString(),
    updatedBy: config.updatedBy,
    createdAt: config.createdAt.toISOString(),
    updatedAt: config.updatedAt.toISOString(),
  };
}

/**
 * PSP Operational Config Admin Controller — see
 * `PspOperationalConfig`'s own docblock for why this exists: a registry
 * for PSP account-level operational/business configuration arranged
 * through a PSP's support/sales channel, which has nowhere else to live.
 */
@ApiTags('Admin — PSP Operational Config')
@ApiBearerAuth()
@Controller('admin/psp-operational-config')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.OPERATOR)
export class PspOperationalConfigAdminController {
  constructor(private readonly configService: PspOperationalConfigService) {}

  @Get()
  @ApiOperation({ summary: 'List PSP operational config records, optionally filtered by pspProvider' })
  @ApiResponse({ status: 200, type: [PspOperationalConfigDto] })
  async list(@Query() query: ListPspOperationalConfigsQuery): Promise<PspOperationalConfigDto[]> {
    const configs = await this.configService.findMany(query.pspProvider);
    return configs.map(toDto);
  }

  @Patch(':pspProvider/:feature')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Create or update a PSP operational config record (upsert — see PspOperationalConfigService)',
  })
  @ApiResponse({ status: 200, type: PspOperationalConfigDto })
  async upsert(
    @Param('pspProvider') pspProvider: PSPProvider,
    @Param('feature') feature: string,
    @Body() dto: UpsertPspOperationalConfigDto,
    @Req() req: any,
  ): Promise<PspOperationalConfigDto> {
    const config = await this.configService.upsert({
      pspProvider,
      feature,
      status: dto.status,
      contactReference: dto.contactReference,
      notes: dto.notes,
      lastVerifiedAt: dto.lastVerifiedAt ? new Date(dto.lastVerifiedAt) : undefined,
      updatedBy: req.user.merchantId,
    });
    return toDto(config);
  }
}
