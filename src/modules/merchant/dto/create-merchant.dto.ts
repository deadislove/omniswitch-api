import {
  IsString,
  MinLength,
  MaxLength,
  Matches,
  IsArray,
  ArrayNotEmpty,
  ArrayMaxSize,
  IsIn,
  IsBoolean,
  IsInt,
  IsOptional,
  IsNumberString,
  ValidateNested,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MATCH_REASON_CODES, MatchReasonCode } from '../match-reason-code';

const VALID_ROLES = ['ADMIN', 'MERCHANT', 'OPERATOR', 'READONLY'];
// Matches PaymentProcessorFactory's actual registered adapters (payment
// module's PSPProvider type also allows 'PAYPAL'/'CHASE', but no adapter
// exists for either yet — entitling a merchant to a PSP this system can't
// actually route to would just be a confusing no-op).
const VALID_PSP_PROVIDERS = ['STRIPE', 'ADYEN'];

export class CreateMerchantDto {
  @ApiProperty({ example: 'merchant_acme_corp', description: 'Business-facing merchant identifier' })
  @IsString()
  @MinLength(3)
  @MaxLength(64)
  @Matches(/^[a-zA-Z0-9_-]+$/, { message: 'merchantId may only contain letters, numbers, underscores and hyphens' })
  merchantId: string;

  @ApiProperty({ example: 'Acme Corp', description: 'Display name — not treated as a verified legal identity' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name: string;

  @ApiPropertyOptional({
    example: 'Acme Corporation Inc.',
    description:
      'Registered legal name, if known at onboarding time. Sanctions/watchlist screening runs against this at full confidence when supplied; falls back to `name` at degraded confidence when omitted. See docs/business-domain/merchants.md.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  legalName?: string;

  @ApiPropertyOptional({
    example: '12-3456789',
    description: 'Tax identification number (EIN, VAT number, etc.), if known at onboarding time.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  taxId?: string;

  @ApiPropertyOptional({
    example: 'US',
    description:
      "ISO 3166-1 alpha-2 country of tax residency/registration, if known at onboarding time — distinct from the CONNECTED-only KYB country, see MerchantEntity.country's own docblock.",
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(2)
  country?: string;

  @ApiProperty({ example: ['MERCHANT'], enum: VALID_ROLES, isArray: true })
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(VALID_ROLES, { each: true })
  roles: string[];

  @ApiPropertyOptional({
    example: 150,
    description: 'Platform fee rate in basis points (150 = 1.5%). Omit to use the default (150).',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  platformFeeBps?: number;

  @ApiPropertyOptional({
    example: 'EUR',
    description:
      'Currency to pay this merchant out in, if different from whatever currency a charge was made in. Omit to settle in whatever currency was charged (the default).',
  })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(3)
  settlementCurrency?: string;

  @ApiPropertyOptional({
    example: 1000,
    description:
      "Reserve rate in basis points of each charge's net amount (1000 = 10%) withheld into a per-merchant reserve instead of paid out immediately. Omit for no reserve (the default).",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  reserveBps?: number;

  @ApiPropertyOptional({
    example: 90,
    description: 'Days a reserve hold sits before it becomes releasable. Ignored if reserveBps is 0/omitted.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  reserveHoldDays?: number;

  @ApiPropertyOptional({
    example: 'PLATFORM',
    enum: ['PLATFORM', 'CONNECTED'],
    description:
      'Marketplace role. Omit for the default, PLATFORM (a flat peer, unchanged from before this existed). CONNECTED requires platformMerchantId.',
  })
  @IsOptional()
  @IsIn(['PLATFORM', 'CONNECTED'])
  accountType?: 'PLATFORM' | 'CONNECTED';

  @ApiPropertyOptional({
    example: 'merchant_acme_platform',
    description:
      'Required, and only allowed, when accountType is CONNECTED — the parent platform merchant this account is onboarded under.',
  })
  @IsOptional()
  @IsString()
  platformMerchantId?: string;

  @ApiPropertyOptional({
    example: 1000,
    description:
      "Rolling reserve in basis points (1000 = 10%) withheld from this merchant's share of each marketplace payout sweep. Only meaningful for a CONNECTED merchant. Omit for no rolling reserve (the default).",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  payoutReserveBps?: number;

  @ApiPropertyOptional({
    example: 90,
    description:
      "Days a payout's withheld rolling reserve sits before it becomes releasable. Ignored if payoutReserveBps is 0/omitted.",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  payoutReserveHoldDays?: number;

  @ApiPropertyOptional({
    example: 'STANDARD',
    enum: ['STANDARD', 'INSTANT'],
    description:
      "This merchant's default net-amount payout rail. Only meaningful for a CONNECTED merchant. Omit for STANDARD (the default) — see MerchantEntity.payoutRail's docblock.",
  })
  @IsOptional()
  @IsIn(['STANDARD', 'INSTANT'])
  payoutRail?: 'STANDARD' | 'INSTANT';

  @ApiPropertyOptional({
    example: ['STRIPE', 'ADYEN'],
    enum: VALID_PSP_PROVIDERS,
    isArray: true,
    description:
      "PSPs this merchant's charges may route through. Omit for the default: every PSP this system has an adapter for (currently STRIPE and ADYEN).",
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(VALID_PSP_PROVIDERS, { each: true })
  enabledPspProviders?: string[];
}

export class UpdateMerchantStatusDto {
  @ApiProperty({ example: false })
  @IsBoolean()
  isActive: boolean;
}

export class TerminateForCauseDto {
  @ApiProperty({
    example: '04',
    enum: MATCH_REASON_CODES,
    description:
      "Mastercard MATCH reason code — see match-reason-code.ts for the full list and each code's real-world meaning.",
  })
  @IsIn(MATCH_REASON_CODES)
  reasonCode: MatchReasonCode;

  @ApiProperty({
    example: 'Dispute rate stayed in the EXCESSIVE chargeback-monitoring tier for 3 consecutive sweeps',
    description:
      'Required — same audit-trail posture as UpdateAmlReviewFlagDto.reason. Recorded alongside the MATCH filing itself.',
  })
  @IsString()
  @MinLength(1)
  reason: string;
}

export class UpdateFeeRateDto {
  @ApiProperty({ example: 125, description: 'New platform fee rate in basis points (125 = 1.25%)' })
  @IsInt()
  @Min(0)
  @Max(10_000)
  platformFeeBps: number;
}

export class FeeTierDto {
  @ApiProperty({
    example: '10000000',
    description:
      "This tier applies once the merchant's trailing current-calendar-month SUCCEEDED charge volume (in minor units, same currency as the charge being priced) reaches this amount",
  })
  @IsNumberString()
  minVolumeMinorUnits: string;

  @ApiProperty({ example: 100, description: 'Platform fee rate for this tier, in basis points' })
  @IsInt()
  @Min(0)
  @Max(10_000)
  bps: number;
}

export class UpdateFeeTiersDto {
  @ApiProperty({
    type: [FeeTierDto],
    description:
      'Volume-based fee schedule, sorted ascending by minVolumeMinorUnits (strictly increasing, no duplicates) — supersedes platformFeeBps once a threshold is reached. Send an empty array to clear it and fall back to the flat platformFeeBps rate for every charge.',
  })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => FeeTierDto)
  tiers: FeeTierDto[];
}

export class UpdateSettlementCurrencyDto {
  @ApiPropertyOptional({
    example: 'EUR',
    description: 'New settlement currency. Omit or send null to go back to settling in whatever currency was charged.',
  })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(3)
  settlementCurrency?: string | null;
}

export class UpdateDisputeNotificationChannelDto {
  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description: "Which channel DisputeNotificationDispatcherService uses for this merchant's dispute events.",
  })
  @IsIn(['EMAIL', 'SLACK', 'WEBHOOK'])
  channel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: 'https://example.com/webhooks/omniswitch-disputes',
    description:
      'Channel-specific destination: a URL for WEBHOOK, a Slack Incoming Webhook URL for SLACK, or an email address for EMAIL. Omit or send null to clear it (DisputeNotificationDispatcherService then skips notifying this merchant entirely).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  target?: string | null;
}

export class UpdateSubscriptionNotificationChannelDto {
  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description:
      "Which channel SubscriptionNotificationDispatcherService uses for this merchant's subscription.past_due/subscription.canceled events. Independent of disputeNotificationChannel.",
  })
  @IsIn(['EMAIL', 'SLACK', 'WEBHOOK'])
  channel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: 'https://example.com/webhooks/omniswitch-subscriptions',
    description:
      'Channel-specific destination: a URL for WEBHOOK, a Slack Incoming Webhook URL for SLACK, or an email address for EMAIL. Omit or send null to clear it (SubscriptionNotificationDispatcherService then skips notifying this merchant entirely).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  target?: string | null;
}

export class UpdateAmlReviewNotificationChannelDto {
  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description:
      "Which channel AmlReviewNotificationDispatcherService uses for this merchant's aml_review.flagged event. Independent of disputeNotificationChannel/subscriptionNotificationChannel.",
  })
  @IsIn(['EMAIL', 'SLACK', 'WEBHOOK'])
  channel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: 'https://example.com/webhooks/omniswitch-aml-review',
    description:
      'Channel-specific destination: a URL for WEBHOOK, a Slack Incoming Webhook URL for SLACK, or an email address for EMAIL. Omit or send null to clear it (AmlReviewNotificationDispatcherService then skips notifying this merchant entirely).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  target?: string | null;
}

export class UpdateMccCodeDto {
  @ApiPropertyOptional({
    example: '5411',
    description:
      'ISO 18245 Merchant Category Code (4 digits). Drives industryRiskCategory via a static risk lookup table (src/modules/merchant/mcc-risk-lookup.ts) — an MCC not in that table resolves to UNKNOWN, the same as leaving this unset. Omit or send null to clear it.',
  })
  @IsOptional()
  @Matches(/^\d{4}$/, { message: 'mccCode must be exactly 4 digits' })
  mccCode?: string | null;
}

export class UpdateCountryDto {
  @ApiPropertyOptional({
    example: 'US',
    description:
      "This merchant's own ISO 3166-1 alpha-2 country of tax residency/registration — see MerchantEntity.country's own docblock. Omit or send null to clear it back to unknown.",
  })
  @IsOptional()
  @Matches(/^[A-Za-z]{2}$/, { message: 'country must be exactly 2 letters' })
  country?: string | null;
}

export class UpdateReservePolicyDto {
  @ApiProperty({
    example: 1000,
    description: "Reserve rate in basis points of each charge's net amount (1000 = 10%). 0 disables the reserve.",
  })
  @IsInt()
  @Min(0)
  @Max(10_000)
  reserveBps: number;

  @ApiProperty({
    example: 90,
    description: 'Days a reserve hold sits before it becomes releasable. Ignored if reserveBps is 0.',
  })
  @IsInt()
  @Min(0)
  @Max(3650)
  reserveHoldDays: number;
}

export class UpdatePayoutReservePolicyDto {
  @ApiProperty({
    example: 1000,
    description:
      'Rolling reserve in basis points withheld from each marketplace payout sweep (1000 = 10%). 0 disables it.',
  })
  @IsInt()
  @Min(0)
  @Max(10_000)
  payoutReserveBps: number;

  @ApiProperty({
    example: 90,
    description:
      "Days a payout's withheld rolling reserve sits before it becomes releasable. Ignored if payoutReserveBps is 0.",
  })
  @IsInt()
  @Min(0)
  @Max(3650)
  payoutReserveHoldDays: number;
}

const VALID_PAYOUT_RAILS = ['STANDARD', 'INSTANT'] as const;

export class UpdatePayoutRailDto {
  @ApiProperty({
    example: 'INSTANT',
    enum: VALID_PAYOUT_RAILS,
    description:
      "Default rail for this merchant's net-amount payout transfer. STANDARD is whatever BANK_TRANSFER_PROVIDER is globally configured (mock/ach/wire); INSTANT settles in minutes for a premium fee (see calculateInstantPayoutFee()). Takes effect on the next scheduled transfer sweep — an explicit per-call rail always overrides this default.",
  })
  @IsIn(VALID_PAYOUT_RAILS)
  payoutRail: 'STANDARD' | 'INSTANT';
}

export class UpdatePspEntitlementDto {
  @ApiProperty({
    example: ['STRIPE', 'ADYEN'],
    enum: VALID_PSP_PROVIDERS,
    isArray: true,
    description:
      "PSPs this merchant's charges may route through. Must be non-empty. Omitting a PSP here does not affect its liveness for other merchants — this is a per-merchant allowlist rather than a global kill switch (use the routing health endpoint / circuit breaker for that).",
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(VALID_PSP_PROVIDERS, { each: true })
  enabledPspProviders: string[];
}

export class UpdateRiskTierAutoDto {
  @ApiProperty({
    example: true,
    description:
      "true: RiskTieringService's daily sweep may adjust this merchant's reserve policy automatically. false: leave it exactly as set (an operator's manual reserve-policy change already sets this to false as a side effect).",
  })
  @IsBoolean()
  enabled: boolean;
}

export class UpdateAmbiguousRiskFlagDto {
  @ApiProperty({ example: true, description: 'true to flag this merchant for observation, false to clear the flag.' })
  @IsBoolean()
  flagged: boolean;

  @ApiProperty({
    example: 'Manually flagging after 3 customer complaints about failed charges this week',
    description:
      "Required — always needs a stated justification, same posture as AmbiguousPaymentService's manual resolution audit trail. Setting this also disables ambiguousRiskAutoManaged: a manual action sticks until explicitly re-enabled via PATCH .../ambiguous-risk-auto.",
  })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason: string;
}

export class UpdateAmbiguousRiskAutoDto {
  @ApiProperty({
    example: true,
    description:
      "true: AmbiguousRiskMonitoringService's automated flag/auto-clear logic may manage this merchant again. false: leave it exactly as set (a manual flag/clear already sets this to false as a side effect).",
  })
  @IsBoolean()
  enabled: boolean;
}

export class UpdateAmlReviewFlagDto {
  @ApiProperty({ example: true, description: 'true to flag this merchant for AML review, false to clear the flag.' })
  @IsBoolean()
  flagged: boolean;

  @ApiProperty({
    example: 'Manually flagging pending compliance review of recent chargebacks',
    description:
      'Required — same audit-trail posture as UpdateAmbiguousRiskFlagDto.reason. Setting this also disables amlReviewAutoManaged: a manual action sticks until explicitly re-enabled via PATCH .../aml-review-auto.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason: string;
}

export class UpdateAmlReviewAutoDto {
  @ApiProperty({
    example: true,
    description:
      "true: AmlReviewMonitoringService's automated flag logic may manage this merchant again. false: leave it exactly as set (a manual flag/clear already sets this to false as a side effect).",
  })
  @IsBoolean()
  enabled: boolean;
}

export class UpdateChargebackMonitoringTierDto {
  @ApiProperty({
    example: 'MONITORING',
    enum: ['NONE', 'MONITORING', 'EXCESSIVE'],
    description: "Manually set or clear this merchant's chargeback-monitoring-program tier.",
  })
  @IsIn(['NONE', 'MONITORING', 'EXCESSIVE'])
  tier: 'NONE' | 'MONITORING' | 'EXCESSIVE';

  @ApiProperty({
    example: 'Manually placed on monitoring pending network correspondence',
    description:
      'Required — same audit-trail posture as UpdateAmlReviewFlagDto.reason. Setting this also disables chargebackMonitoringAutoManaged: a manual action sticks until explicitly re-enabled via PATCH .../chargeback-monitoring-auto.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason: string;
}

export class UpdateChargebackMonitoringAutoDto {
  @ApiProperty({
    example: true,
    description:
      "true: ChargebackMonitoringService's automated tier logic may manage this merchant again. false: leave it exactly as set (a manual tier change already sets this to false as a side effect).",
  })
  @IsBoolean()
  enabled: boolean;
}

export class UpdateChargebackMonitoringNotificationChannelDto {
  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description:
      "Which channel ChargebackMonitoringNotificationDispatcherService uses for this merchant's chargeback_monitoring.tier_changed event. Independent of amlReviewNotificationChannel/disputeNotificationChannel/subscriptionNotificationChannel.",
  })
  @IsIn(['EMAIL', 'SLACK', 'WEBHOOK'])
  channel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: 'https://example.com/webhooks/omniswitch-chargeback-monitoring',
    description:
      'Channel-specific destination: a URL for WEBHOOK, a Slack Incoming Webhook URL for SLACK, or an email address for EMAIL. Omit or send null to clear it (notifications then skip this merchant entirely).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  target?: string | null;
}

export class UpdateSanctionsReviewDto {
  @ApiProperty({
    example: 'CLEARED',
    enum: ['CLEARED', 'CONFIRMED'],
    description:
      'CLEARED: this match is a false positive — resets sanctionsScreeningStatus back to CLEAR. CONFIRMED: this is a real match — sanctionsScreeningStatus is left exactly as it was (stays visibly flagged).',
  })
  @IsIn(['CLEARED', 'CONFIRMED'])
  resolution: 'CLEARED' | 'CONFIRMED';

  @ApiProperty({
    example: 'Common name, confirmed via secondary ID document this is not the same individual',
    description: 'Required — same audit-trail posture as UpdateAmlReviewFlagDto.reason.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason: string;
}

export class UpdateOperationalNotesDto {
  @ApiProperty({
    example: 'Primary contact: Jane Doe (jane@acme.com). Negotiated a 60-day payout hold exception in Q3 2026.',
    description:
      'Free-form — who the account contact is, special terms negotiated, past known issues/escalations. Replaces the previous value entirely (not appended).',
  })
  @IsString()
  @MaxLength(5000)
  notes: string;
}

export class UpdateSanctionsNotificationChannelDto {
  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description:
      "Which channel SanctionsNotificationDispatcherService uses for this merchant's sanctions-screening events. Independent of every other *-notification-channel setting.",
  })
  @IsIn(['EMAIL', 'SLACK', 'WEBHOOK'])
  channel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: 'https://example.com/webhooks/omniswitch-sanctions',
    description:
      'Channel-specific destination: a URL for WEBHOOK, a Slack Incoming Webhook URL for SLACK, or an email address for EMAIL. Omit or send null to clear it (no notification sent until one is set).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  target?: string | null;
}

export class BeneficialOwnerDto {
  @ApiProperty({ example: 'Jane Doe' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name: string;

  @ApiProperty({
    example: 30,
    description:
      'Ownership percentage (0-100). Real UBO regulations generally require identifying anyone at or above 25% — not enforced here, just recorded.',
  })
  @IsInt()
  @Min(0)
  @Max(100)
  ownershipPercentage: number;
}

export class SubmitKybDto {
  @ApiProperty({ example: 'Acme Marketplace Sellers LLC', description: 'Registered business/legal name' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  legalName: string;

  @ApiProperty({
    example: '12-3456789',
    description:
      'Tax identification / company registration number — not validated against any real registry by this mock',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  taxId: string;

  @ApiProperty({ example: 'US', description: 'ISO 3166-1 alpha-2 country of registration' })
  @IsString()
  @MinLength(2)
  @MaxLength(2)
  country: string;

  @ApiPropertyOptional({
    type: [BeneficialOwnerDto],
    description: 'Beneficial owners, if known at submission time. Omit if not yet collected.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => BeneficialOwnerDto)
  beneficialOwners?: BeneficialOwnerDto[];
}

export class SubmitKycDto {
  @ApiProperty({ example: 'Acme Marketplace Sellers LLC', description: 'Registered business/legal name' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  legalName: string;

  @ApiProperty({
    example: '12-3456789',
    description:
      'Tax identification number (EIN, VAT number, etc.) — not validated against any real registry by this mock',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  taxId: string;
}

export class MerchantSummaryDto {
  @ApiProperty({ example: 'merchant_acme_corp' })
  merchantId: string;

  @ApiProperty({ example: 'Acme Corp' })
  name: string;

  @ApiProperty({ example: 'ak_1a2b3c4d5e6f...' })
  apiKeyId: string;

  @ApiProperty({ example: ['MERCHANT'], enum: VALID_ROLES, isArray: true })
  roles: string[];

  @ApiProperty({ example: true })
  isActive: boolean;

  @ApiProperty({
    example: 150,
    description:
      "Basis points — 150 = 1.5%. The rate actually used for any given charge may be lower if feeTiers is set and this merchant's trailing monthly volume has reached a tier.",
  })
  platformFeeBps: number;

  @ApiPropertyOptional({
    type: [FeeTierDto],
    description:
      'Volume-based fee schedule, if configured — absent/empty means every charge uses the flat platformFeeBps rate',
  })
  feeTiers?: FeeTierDto[];

  @ApiProperty({ example: 'EUR', nullable: true, description: 'null means "settle in whatever currency was charged"' })
  settlementCurrency: string | null;

  @ApiProperty({
    example: 1000,
    description: 'Basis points of net amount withheld per charge into a reserve — 0 means no reserve',
  })
  reserveBps: number;

  @ApiProperty({ example: 90, description: 'Days a reserve hold sits before it becomes releasable' })
  reserveHoldDays: number;

  @ApiProperty({
    example: true,
    description:
      "Whether RiskTieringService's daily sweep may adjust reserveBps/reserveHoldDays automatically for this merchant",
  })
  riskTierAutoManaged: boolean;

  @ApiPropertyOptional({ example: '5411', nullable: true, description: 'ISO 18245 Merchant Category Code, if set' })
  mccCode?: string | null;

  @ApiProperty({
    example: 'UNKNOWN',
    enum: ['LOW', 'MEDIUM', 'HIGH', 'UNKNOWN'],
    description: 'Derived from mccCode via a static risk lookup table — UNKNOWN when no mccCode is set',
  })
  industryRiskCategory: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';

  @ApiProperty({ example: 'PLATFORM', enum: ['PLATFORM', 'CONNECTED'] })
  accountType: 'PLATFORM' | 'CONNECTED';

  @ApiProperty({
    example: null,
    nullable: true,
    description: "The parent platform merchant's merchantId — only set when accountType is CONNECTED",
  })
  platformMerchantId: string | null;

  @ApiProperty({
    example: 1000,
    description:
      'Basis points withheld from each marketplace payout sweep as a rolling reserve — 0 means none. Only meaningful for a CONNECTED merchant',
  })
  payoutReserveBps: number;

  @ApiProperty({
    example: 90,
    description: "Days a payout's withheld rolling reserve sits before it becomes releasable",
  })
  payoutReserveHoldDays: number;

  @ApiProperty({
    example: 'STANDARD',
    enum: VALID_PAYOUT_RAILS,
    description: "This merchant's default net-amount payout rail — see UpdatePayoutRailDto.payoutRail",
  })
  payoutRail: 'STANDARD' | 'INSTANT';

  @ApiProperty({
    example: 'NOT_STARTED',
    enum: ['NOT_STARTED', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED'],
    description:
      'Onboarding/KYC review status — only meaningful for a CONNECTED merchant, gates payouts (not charges). PENDING_REVIEW only occurs with KYC_PROVIDER=persona (a real async-reviewing provider); the mock provider always resolves straight to VERIFIED/REJECTED.',
  })
  kycStatus: 'NOT_STARTED' | 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED';

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      "The KYC provider's own application id — set while kycStatus is PENDING_REVIEW, used to look this merchant back up when POST /webhooks/kyc reports a decision.",
  })
  kycApplicationId: string | null;

  @ApiProperty({
    example: 'NOT_STARTED',
    enum: ['NOT_STARTED', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED'],
    description:
      'Business (not individual) verification status — independent of kycStatus, only meaningful for a CONNECTED merchant. Not currently wired into any payout gate; see docs/business-domain/merchants.md.',
  })
  kybStatus: 'NOT_STARTED' | 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED';

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      "The KYB provider's own application id — set while kybStatus is PENDING_REVIEW, used to look this merchant back up when POST /webhooks/kyb reports a decision.",
  })
  kybApplicationId: string | null;

  @ApiProperty({
    example: ['STRIPE', 'ADYEN'],
    enum: VALID_PSP_PROVIDERS,
    isArray: true,
    description: "PSPs this merchant's charges may route through",
  })
  enabledPspProviders: string[];

  @ApiProperty({
    example: false,
    description:
      "Passive risk-observation flag — set when this merchant's AMBIGUOUS payment incidents cross a volume or streak threshold. Does not affect how charges are processed; visibility only.",
  })
  ambiguousRiskFlagged: boolean;

  @ApiProperty({ example: null, nullable: true })
  ambiguousRiskFlaggedAt: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description: "Why this merchant is flagged — automated summary or an operator's own stated reason",
  })
  ambiguousRiskFlagReason: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      'merchantId of the ADMIN/OPERATOR who manually flagged/cleared this merchant — null when the current state was set automatically',
  })
  ambiguousRiskFlaggedBy: string | null;

  @ApiProperty({
    example: true,
    description:
      "Whether AmbiguousRiskMonitoringService's automated flag/auto-clear logic may manage this merchant's ambiguousRiskFlagged",
  })
  ambiguousRiskAutoManaged: boolean;

  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description: "Which channel this merchant's dispute.created/dispute.resolved notifications go out on.",
  })
  disputeNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiProperty({
    example: null,
    nullable: true,
    description: 'Channel-specific destination — null means no notification is sent for this merchant.',
  })
  disputeNotificationTarget: string | null;

  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description:
      "Which channel this merchant's subscription.past_due/subscription.canceled notifications go out on. Independent of disputeNotificationChannel.",
  })
  subscriptionNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiProperty({
    example: null,
    nullable: true,
    description: 'Channel-specific destination — null means no subscription notification is sent for this merchant.',
  })
  subscriptionNotificationTarget: string | null;

  @ApiProperty({
    example: false,
    description:
      'Passive AML-review observation flag (HIGH industryRiskCategory merchants only) — set when AmlReviewMonitoringService sees enough hard-decline events in a rolling window. Does not affect how charges are processed; visibility only.',
  })
  amlReviewFlagged: boolean;

  @ApiProperty({ example: null, nullable: true })
  amlReviewFlaggedAt: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description: "Why this merchant is flagged — automated summary or an operator's own stated reason",
  })
  amlReviewFlagReason: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      'merchantId of the ADMIN/OPERATOR who manually flagged/cleared this merchant — null when the current state was set automatically',
  })
  amlReviewFlaggedBy: string | null;

  @ApiProperty({
    example: true,
    description:
      "Whether AmlReviewMonitoringService's automated flag logic may manage this merchant's amlReviewFlagged",
  })
  amlReviewAutoManaged: boolean;

  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description: "Which channel this merchant's aml_review.flagged notification goes out on, if it ever trips.",
  })
  amlReviewNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiProperty({
    example: null,
    nullable: true,
    description: 'Channel-specific destination — null means no AML-review notification is sent for this merchant.',
  })
  amlReviewNotificationTarget: string | null;

  @ApiProperty({
    example: 'NONE',
    enum: ['NONE', 'MONITORING', 'EXCESSIVE'],
    description:
      'Network chargeback-monitoring program standing (the mechanism real card networks implement as Visa VDMP / Mastercard ECP) — set by ChargebackMonitoringService from the dispute-to-transaction ratio over a rolling window. Independent of riskTier/reserveBps, which answer a different question entirely (reserve pricing, rather than network compliance exposure).',
  })
  chargebackMonitoringTier: 'NONE' | 'MONITORING' | 'EXCESSIVE';

  @ApiProperty({ example: null, nullable: true })
  chargebackMonitoringFlaggedAt: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description: "Why this merchant is at this tier — automated summary or an operator's own stated reason",
  })
  chargebackMonitoringReason: string | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      'merchantId of the ADMIN/OPERATOR who manually set this tier — null when the current state was set automatically',
  })
  chargebackMonitoringFlaggedBy: string | null;

  @ApiProperty({
    example: true,
    description: "Whether ChargebackMonitoringService's automated tier logic may manage this merchant's tier",
  })
  chargebackMonitoringAutoManaged: boolean;

  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description: "Which channel this merchant's chargeback-monitoring tier-change notification goes out on.",
  })
  chargebackMonitoringNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiProperty({
    example: null,
    nullable: true,
    description:
      'Channel-specific destination — null means no chargeback-monitoring notification is sent for this merchant.',
  })
  chargebackMonitoringNotificationTarget: string | null;

  @ApiPropertyOptional({ example: null, nullable: true, description: 'Registered legal name, if supplied' })
  legalName?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true, description: 'Tax identification number, if supplied' })
  taxId?: string | null;

  @ApiPropertyOptional({
    example: 'US',
    nullable: true,
    description: "ISO 3166-1 alpha-2 tax-residency country, if known — see MerchantEntity.country's own docblock",
  })
  country?: string | null;

  @ApiProperty({
    example: 'CLEAR',
    enum: ['NOT_SCREENED', 'CLEAR', 'POTENTIAL_MATCH', 'HIT'],
    description:
      'Sanctions/watchlist screening outcome. A HIT blocks the onboarding/KYC action that would have produced it — a HIT seen here only ever comes from the periodic sweep finding a merchant clean at onboarding but since listed.',
  })
  sanctionsScreeningStatus: 'NOT_SCREENED' | 'CLEAR' | 'POTENTIAL_MATCH' | 'HIT';

  @ApiPropertyOptional({ example: null, nullable: true })
  sanctionsScreenedAt?: string | null;

  @ApiPropertyOptional({
    example: null,
    nullable: true,
    description: 'The matched list entry and score, if any — null when CLEAR/NOT_SCREENED',
  })
  sanctionsMatchDetails?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  sanctionsReviewedBy?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  sanctionsReviewedAt?: string | null;

  @ApiProperty({
    example: 'WEBHOOK',
    enum: ['EMAIL', 'SLACK', 'WEBHOOK'],
    description: "Which channel this merchant's sanctions-screening notifications go out on.",
  })
  sanctionsNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @ApiPropertyOptional({
    example: null,
    nullable: true,
    description: 'Channel-specific destination — null means no sanctions notification is sent for this merchant.',
  })
  sanctionsNotificationTarget?: string | null;

  @ApiProperty({
    description:
      'Whether isActive=false on this merchant is a card-network termination for cause (see TerminateForCauseDto), rather than an ordinary deactivation.',
  })
  matchTerminatedForCause: boolean;

  @ApiPropertyOptional({ example: null, nullable: true })
  matchReasonCode?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  matchReason?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  matchTerminatedBy?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  matchTerminatedAt?: string | null;

  @ApiPropertyOptional({
    example: null,
    nullable: true,
    description: 'Null until the MATCH filing actually succeeds — POST .../match/report retries it if still null.',
  })
  matchReportedAt?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  matchReportId?: string | null;

  @ApiPropertyOptional({
    example: null,
    nullable: true,
    description: 'Free-form operator notes — see PATCH :merchantId/operational-notes.',
  })
  operationalNotes?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  operationalNotesUpdatedBy?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  operationalNotesUpdatedAt?: string | null;

  @ApiProperty()
  createdAt: string;

  @ApiProperty()
  updatedAt: string;
}

export class MerchantCreatedResponseDto extends MerchantSummaryDto {
  @ApiProperty({ example: 'sk_1a2b3c4d5e6f...', description: 'Shown once — store it now' })
  apiKeySecret: string;

  @ApiProperty({ example: 'a1b2c3d4e5f6...', description: 'Shown once — store it now' })
  hmacSecret: string;

  @ApiProperty({ example: 'Store apiKeySecret and hmacSecret now — they will not be shown again.' })
  warning: string;
}

export class RotateApiKeyResponseDto {
  @ApiProperty({ example: 'merchant_acme_corp' })
  merchantId: string;

  @ApiProperty({ example: 'sk_1a2b3c4d5e6f...', description: 'Shown once — store it now' })
  apiKeySecret: string;

  @ApiProperty({ example: 'Store this now — it will not be shown again.' })
  warning: string;
}

export class RotateHmacSecretResponseDto {
  @ApiProperty({ example: 'merchant_acme_corp' })
  merchantId: string;

  @ApiProperty({ example: 'a1b2c3d4e5f6...', description: 'Shown once — store it now' })
  hmacSecret: string;

  @ApiProperty({ example: 'Store this now — it will not be shown again.' })
  warning: string;
}

export class RevokeSessionsResponseDto {
  @ApiProperty({ example: 'merchant_acme_corp' })
  merchantId: string;

  @ApiProperty({ example: true })
  revoked: boolean;
}
