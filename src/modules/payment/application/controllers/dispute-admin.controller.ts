import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  MinLength,
  MaxLength,
  IsOptional,
  IsIn,
  IsArray,
  ArrayMinSize,
  ValidateNested,
  IsDateString,
  IsEnum,
} from 'class-validator';
import { Type } from 'class-transformer';
import { DisputeService } from '../services/dispute.service';
import { JwtAuthGuard } from '../../../../shared/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../shared/guards/roles.guard';
import { Roles, UserRole } from '../../../../shared/decorators/roles.decorator';
import { Dispute, DisputeStatus } from '../../domain/aggregates/dispute.aggregate';
import { DisputeAutoDecision, evidenceGuidanceFor } from '../../domain/services/dispute-policy';
import { MatchCriterionType } from '../../domain/services/dispute-evidence';

const MATCH_CRITERION_TYPES: MatchCriterionType[] = [
  'ACCOUNT_ID',
  'DEVICE_FINGERPRINT',
  'IP',
  'SHIPPING_ADDRESS',
  'EMAIL',
  'PHONE',
];

const DISPUTE_STATUSES: DisputeStatus[] = [
  'NEEDS_RESPONSE',
  'UNDER_REVIEW',
  'PRE_ARBITRATION',
  'ARBITRATION',
  'WON',
  'LOST',
];
const DISPUTE_AUTO_DECISIONS: DisputeAutoDecision[] = ['ACCEPT', 'CONTEST', 'MANUAL_REVIEW'];

class SubmitEvidenceDto {
  @ApiProperty({ example: "Tracking number 1Z999 shows delivery confirmed on the customer's doorstep." })
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  evidence: string;
}

class DecidePreArbitrationDto {
  @ApiProperty({
    enum: ['ACCEPT', 'DECLINE'],
    description:
      "ACCEPT concedes the loss immediately (no further cost). DECLINE escalates to scheme arbitration — commits to a filing fee, see dispute-policy.ts's decidePreArbitrationAction() for when this is actually worth it.",
  })
  @IsIn(['ACCEPT', 'DECLINE'])
  decision: 'ACCEPT' | 'DECLINE';
}

class MatchedCriterionDto {
  @ApiProperty({ enum: MATCH_CRITERION_TYPES })
  @IsEnum(MATCH_CRITERION_TYPES)
  type: MatchCriterionType;

  @ApiProperty({
    example: 'fp_9f8a7b6c',
    description: 'The actual matching value, e.g. the device fingerprint ID itself',
  })
  @IsString()
  value: string;
}

class SubmitStructuredEvidenceDto {
  @ApiProperty({
    type: [String],
    example: ['pay_abc123', 'pay_def456'],
    description:
      'At least 2 required for CE3.0 eligibility — must already be confirmed undisputed/not-charged-back/not-fraud-refunded by the caller before listing them here.',
  })
  @IsArray()
  @ArrayMinSize(2)
  @IsString({ each: true })
  priorUndisputedPaymentIds: string[];

  @ApiProperty({
    type: [MatchedCriterionDto],
    description:
      'At least 2 required, at least one must be ACCOUNT_ID or DEVICE_FINGERPRINT — see evaluateCompellingEvidence3Eligibility().',
  })
  @IsArray()
  @ArrayMinSize(2)
  @ValidateNested({ each: true })
  @Type(() => MatchedCriterionDto)
  matchedCriteria: MatchedCriterionDto[];

  @ApiProperty({
    type: [String],
    description:
      'One ISO date per entry in priorUndisputedPaymentIds, same order — each must fall 120-365 days before the disputed transaction.',
  })
  @IsArray()
  @IsDateString({}, { each: true })
  transactionDates: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deliveryProof?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deviceIpMatch?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  freeText?: string;
}

class ListDisputesQuery {
  @ApiPropertyOptional({ example: 'merchant_acme_corp' })
  @IsOptional()
  @IsString()
  merchantId?: string;

  @ApiPropertyOptional({ enum: DISPUTE_STATUSES })
  @IsOptional()
  @IsIn(DISPUTE_STATUSES)
  status?: DisputeStatus;
}

class DisputeSummaryDto {
  @ApiProperty({ example: 'a1b2c3d4-...' })
  id: string;

  @ApiProperty({ example: 'pay_abc123' })
  paymentId: string;

  @ApiProperty({ example: 'merchant_acme_corp' })
  merchantId: string;

  @ApiProperty({ example: 'STRIPE' })
  pspProvider: string;

  @ApiProperty({
    example: 'dp_stripe_abc123',
    description: "The PSP's own id for this dispute — not the original payment's transaction id",
  })
  pspDisputeId: string;

  @ApiProperty({ example: 99.99 })
  amount: number;

  @ApiProperty({ example: 'USD' })
  currency: string;

  @ApiPropertyOptional({ example: 'fraudulent' })
  reason?: string;

  @ApiProperty({ enum: DISPUTE_STATUSES })
  status: DisputeStatus;

  @ApiProperty({ description: 'Deadline to respond — defaults to 7 days after creation' })
  respondBy: string;

  @ApiPropertyOptional({
    description:
      "Evidence text submitted via POST :id/evidence, if any — either an operator's own submission, or an automated one if autoDecision is CONTEST",
  })
  evidence?: string;

  @ApiPropertyOptional({
    enum: DISPUTE_AUTO_DECISIONS,
    description:
      "DisputeService's policy recommendation, computed once at creation (see dispute-policy.ts): " +
      'ACCEPT/MANUAL_REVIEW are advisory only (this system has no PSP "accept" action to call); ' +
      'CONTEST already auto-submitted templated evidence — status will be UNDER_REVIEW rather than NEEDS_RESPONSE.',
  })
  autoDecision?: DisputeAutoDecision;

  @ApiProperty({
    description:
      'What evidence this reason code actually needs to win — shown regardless of autoDecision, since an operator overriding a MANUAL_REVIEW recommendation still needs this',
  })
  evidenceGuidance: string;

  @ApiPropertyOptional({
    example: null,
    nullable: true,
    description:
      "The delegation this dispute's underlying charge was made under, if any — snapshotted from the payment at dispute-creation time. Null for a human-initiated charge.",
  })
  delegationId?: string;

  @ApiPropertyOptional({
    enum: ['human', 'agent'],
    description:
      "Whether the disputed charge was human- or agent-initiated — snapshotted from the payment at dispute-creation time. Data capture only; this system doesn't decide liability based on it.",
  })
  initiatedBy?: 'human' | 'agent';

  @ApiPropertyOptional({
    enum: ['LOW', 'MEDIUM', 'HIGH'],
    nullable: true,
    description:
      "The charging merchant's risk tier at the exact moment autoDecision was computed (see dispute-policy.ts's merchantRiskTier param) — audit-only, a snapshot not a live join. Null if the merchant had no evaluable tier at that moment (treated the same as MEDIUM for the decision itself).",
  })
  merchantRiskTierAtDecision?: 'LOW' | 'MEDIUM' | 'HIGH';

  @ApiPropertyOptional({
    description:
      "Stripe's own enhanced_eligibility_types from charge.dispute.created (e.g. visa_compelling_evidence_3) — always undefined for an Adyen dispute, which has no equivalent field. See dispute-evidence.ts.",
  })
  enhancedEligibilityTypes?: string[];

  @ApiPropertyOptional({
    description:
      'CE3.0-shaped structured evidence, if submitted via POST :id/structured-evidence instead of the free-text :id/evidence — mutually exclusive with `evidence` above.',
  })
  structuredEvidence?: Record<string, unknown>;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

function toSummary(dispute: Dispute): DisputeSummaryDto {
  return {
    id: dispute.id,
    paymentId: dispute.paymentId,
    merchantId: dispute.merchantId,
    pspProvider: dispute.pspProvider,
    pspDisputeId: dispute.pspDisputeId,
    amount: dispute.amount.amount,
    currency: dispute.amount.currency.code,
    reason: dispute.reason,
    status: dispute.status,
    respondBy: dispute.respondBy.toISOString(),
    evidence: dispute.evidence,
    autoDecision: dispute.autoDecision,
    evidenceGuidance: evidenceGuidanceFor(dispute.reason),
    delegationId: dispute.delegationId,
    initiatedBy: dispute.initiatedBy,
    merchantRiskTierAtDecision: dispute.merchantRiskTierAtDecision,
    enhancedEligibilityTypes: dispute.enhancedEligibilityTypes,
    structuredEvidence: dispute.structuredEvidence as unknown as Record<string, unknown> | undefined,
    createdAt: dispute.createdAt.toISOString(),
    updatedAt: dispute.updatedAt.toISOString(),
  };
}

/**
 * Dispute Admin Controller
 * The API surface for a payment that's entered DISPUTED via webhook —
 * listing, representment, and the response deadline. See Dispute
 * aggregate's docblock and DisputeService for the full design.
 */
@ApiTags('Admin — Disputes')
@ApiBearerAuth()
@Controller('admin/disputes')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.OPERATOR)
export class DisputeAdminController {
  constructor(private readonly disputeService: DisputeService) {}

  @Get()
  @ApiOperation({ summary: 'List disputes, optionally filtered by merchant and/or status' })
  @ApiResponse({ status: 200, type: [DisputeSummaryDto] })
  async list(@Query() query: ListDisputesQuery): Promise<DisputeSummaryDto[]> {
    const disputes = await this.disputeService.findMany({
      merchantId: query.merchantId,
      status: query.status,
    });
    return disputes.map(toSummary);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single dispute by id' })
  @ApiResponse({ status: 200, type: DisputeSummaryDto })
  @ApiResponse({ status: 404, description: 'Dispute not found' })
  async getById(@Param('id') id: string): Promise<DisputeSummaryDto> {
    const dispute = await this.disputeService.findById(id);
    if (!dispute) {
      throw new NotFoundException({ statusCode: 404, error: `Dispute ${id} not found`, code: 'DISPUTE_NOT_FOUND' });
    }
    return toSummary(dispute);
  }

  @Post(':id/evidence')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit evidence to contest a NEEDS_RESPONSE dispute (representment) — calls the PSP' })
  @ApiResponse({ status: 200, type: DisputeSummaryDto })
  @ApiResponse({ status: 404, description: 'Dispute not found' })
  @ApiResponse({ status: 409, description: 'Dispute is not in NEEDS_RESPONSE status' })
  @ApiResponse({ status: 422, description: 'PSP declined the evidence submission' })
  async submitEvidence(@Param('id') id: string, @Body() dto: SubmitEvidenceDto): Promise<DisputeSummaryDto> {
    const dispute = await this.disputeService.submitEvidence(id, dto.evidence);
    return toSummary(dispute);
  }

  @Post(':id/structured-evidence')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Submit CE3.0-shaped structured evidence to contest a NEEDS_RESPONSE dispute — alternative to POST :id/evidence',
  })
  @ApiResponse({ status: 200, type: DisputeSummaryDto })
  @ApiResponse({ status: 404, description: 'Dispute not found' })
  @ApiResponse({ status: 409, description: 'Dispute is not in NEEDS_RESPONSE status' })
  @ApiResponse({ status: 422, description: 'PSP declined the evidence submission' })
  async submitStructuredEvidence(
    @Param('id') id: string,
    @Body() dto: SubmitStructuredEvidenceDto,
  ): Promise<DisputeSummaryDto> {
    const dispute = await this.disputeService.submitStructuredEvidence(id, {
      priorUndisputedPaymentIds: dto.priorUndisputedPaymentIds,
      matchedCriteria: dto.matchedCriteria,
      transactionDates: dto.transactionDates.map((d) => new Date(d)),
      deliveryProof: dto.deliveryProof,
      deviceIpMatch: dto.deviceIpMatch,
      freeText: dto.freeText,
    });
    return toSummary(dispute);
  }

  @Post(':id/pre-arbitration')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Decide an open PRE_ARBITRATION case (ADYEN disputes only — see Dispute.openPreArbitration()'s docblock)",
  })
  @ApiResponse({ status: 200, type: DisputeSummaryDto })
  @ApiResponse({ status: 404, description: 'Dispute not found' })
  @ApiResponse({ status: 409, description: 'Dispute is not in PRE_ARBITRATION status' })
  @ApiResponse({ status: 422, description: 'PSP declined the pre-arbitration response' })
  async decidePreArbitration(
    @Param('id') id: string,
    @Body() dto: DecidePreArbitrationDto,
  ): Promise<DisputeSummaryDto> {
    const dispute = await this.disputeService.decidePreArbitration(id, dto.decision);
    return toSummary(dispute);
  }
}
