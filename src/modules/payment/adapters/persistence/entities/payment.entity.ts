import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';
import { PaymentStatus } from '../../../domain/value-objects/payment-status.vo';
import { PSPProvider } from '../../../domain/aggregates/payment.aggregate';

// Not a literal `@Index(['merchantId', 'idempotencyKey'], {unique: true})`
// below — the real DB-level constraint (managed by migrations, see
// ScopeIdempotencyKeyToMerchant) is `UNIQUE (merchant_id,
// idempotency_key, created_at)`: `created_at` has to be part of it
// because `payments` is partitioned by that column (Postgres requires
// every unique constraint on a partitioned table to include the
// partition key). TypeORM's own migration-generation isn't used in this
// codebase (all migrations here are hand-written), so this decorator is
// documentation only, never a live schema-sync source — expressing the
// true 3-column constraint here would be misleading in the other
// direction (implying TypeORM manages it), so it's left off entirely
// rather than declared incorrectly.
@Entity('payments')
@Index(['merchantId', 'createdAt'])
@Index(['status'])
@Index(['pspTransactionId'])
export class PaymentEntity {
  @PrimaryColumn('uuid')
  id: string;

  @Column({ name: 'merchant_id' })
  @Index()
  merchantId: string;

  @Column({ name: 'customer_id', nullable: true })
  customerId?: string;

  /**
   * Real, indexed columns — promoted (Phase 1) from the old
   * `paymentMetadata` jsonb bag (`{delegationId, initiatedBy}`), which
   * had no query surface of its own. `delegationId` is `null` for a
   * human-initiated charge; `initiatedBy` always has a value (`'human'`
   * is the default for every charge that isn't an AGENT-authenticated
   * one — see PaymentCheckoutSaga/PaymentController.charge()). See
   * DisputeEntity's matching columns, snapshotted at dispute-creation
   * time from these.
   */
  @Column({ name: 'delegation_id', type: 'uuid', nullable: true })
  @Index()
  delegationId?: string;

  @Column({ name: 'initiated_by', type: 'varchar', default: 'human' })
  initiatedBy: 'human' | 'agent';

  @Column({ name: 'order_id', nullable: true })
  orderId?: string;

  // Money stored as minor units (bigint as string for PostgreSQL BIGINT)
  @Column({ name: 'amount_minor_units', type: 'bigint' })
  amountMinorUnits: string;

  @Column({ name: 'currency_code', length: 3 })
  currencyCode: string;

  @Column({ name: 'currency_minor_units', type: 'int' })
  currencyMinorUnits: number;

  @Column({
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.PENDING,
  })
  status: PaymentStatus;

  // Not unique on its own at the DB level — see the class-level comment
  // above. No standalone index either: every lookup filters by
  // merchantId + idempotencyKey together (findByIdempotencyKey()), which
  // the UNIQUE (merchant_id, idempotency_key, created_at) constraint's
  // own index already serves as a leftmost-prefix match.
  @Column({ name: 'idempotency_key' })
  idempotencyKey: string;

  @Column({ name: 'psp_provider', nullable: true, type: 'varchar' })
  pspProvider?: PSPProvider;

  @Column({ name: 'psp_transaction_id', nullable: true })
  pspTransactionId?: string;

  @Column({ name: 'psp_raw_response', type: 'jsonb', nullable: true })
  pspRawResponse?: Record<string, unknown>;

  @Column({ name: 'risk_score', type: 'int', nullable: true })
  riskScore?: number;

  /**
   * The PSP's own transaction-level fraud/risk signal (Stripe Radar's
   * outcome, Adyen's fraudResult) — see PspRiskSignal's docblock in
   * payment.aggregate.ts for why this is a separate column from
   * riskScore rather than merged into it. `{riskLevel?, riskScore?}`,
   * both optional depending on which PSP handled this charge and
   * whether it populated the field at all.
   */
  @Column({ name: 'psp_risk_signal', type: 'jsonb', nullable: true })
  pspRiskSignal?: Record<string, unknown>;

  @Column({ name: 'three_ds_result', type: 'jsonb', nullable: true })
  threeDSResult?: Record<string, unknown>;

  @Column({ name: 'refunds', type: 'jsonb', default: '[]' })
  refunds: Record<string, unknown>[];

  @Column({ name: 'captures', type: 'jsonb', default: '[]' })
  captures: Record<string, unknown>[];

  @Column({ name: 'failure_reason', nullable: true })
  failureReason?: string;

  @Column({ name: 'failure_code', nullable: true })
  failureCode?: string;

  @Column({ name: 'description', nullable: true })
  description?: string;

  @Column({ name: 'statement_descriptor', nullable: true })
  statementDescriptor?: string;

  @Column({ name: 'payment_metadata', type: 'jsonb', nullable: true })
  paymentMetadata?: Record<string, string>;

  // BIN info stored as JSONB
  @Column({ name: 'bin_info', type: 'jsonb', nullable: true })
  binInfo?: Record<string, unknown>;

  // FX snapshot if currency conversion occurred
  @Column({ name: 'fx_snapshot', type: 'jsonb', nullable: true })
  fxSnapshot?: Record<string, unknown>;

  /**
   * The rate actually applied to this payment's merchant payout leg, the
   * first time it was settlement-converted — see
   * PaymentAggregate.recordSettlementConversion()'s docblock for why this
   * is recorded once and reused (not re-derived) for refunds/dispute
   * losses. Distinct from fxSnapshot above, which is about the *charge*
   * amount itself potentially having been converted (presentment
   * currency) — this is about the separate settlement/payout leg.
   */
  @Column({ name: 'settlement_conversion', type: 'jsonb', nullable: true })
  settlementConversion?: { currency: string; rate: number; provider: string };

  /**
   * A cross-border audit record rather than a tax calculation — see
   * PaymentAggregate.recordTaxRecord()'s and
   * src/modules/payment/domain/services/tax-record.ts's docblocks. Only
   * set when this charge was cross-border (same condition as
   * settlementConversion above being present) and a BinInfo was
   * available to derive a jurisdiction from.
   */
  @Column({ name: 'tax_record', type: 'jsonb', nullable: true })
  taxRecord?: {
    jurisdiction: string;
    jurisdictionBasis: 'card-issuing-country';
    collectedAmountMinorUnits: string;
    currencyCode: string;
    capturedAt: string;
  };

  /**
   * The marketplace `splits` this payment was actually charged with, if
   * any — recorded once at charge time (see
   * PaymentAggregate.recordSplits()'s docblock) so a later refund or lost
   * dispute can reverse each recipient's share proportionally rather than
   * only ever debiting the charging (platform) merchant's own account.
   * `settlementConversion` per split is present when that recipient had
   * their own settlement currency at charge time — independent of this
   * payment's own `settlementConversion` column above.
   */
  @Column({ name: 'splits', type: 'jsonb', nullable: true })
  splits?: {
    merchantId: string;
    amountMinorUnits: string;
    currencyCode: string;
    settlementConversion?: { currency: string; rate: number; provider: string };
  }[];

  /**
   * Audit trail for AmbiguousPaymentService.resolve() — deliberately
   * separate columns from failureReason/failureCode above, which real
   * PSP declines also write; conflating an operator's manual-override
   * note into those would make it ambiguous later which kind of event
   * actually produced a given FAILED payment's reason. Explicit
   * type: 'varchar' on the two string columns — see MerchantEntity's
   * mfaSecretCiphertext comment for why a `string | undefined` column
   * needs this (TypeORM's reflected design:type collapses the union to
   * bare Object without it).
   */
  @Column({ name: 'ambiguous_resolved_by', type: 'varchar', nullable: true })
  ambiguousResolvedBy?: string;

  @Column({ name: 'ambiguous_resolved_reason', type: 'varchar', nullable: true })
  ambiguousResolvedReason?: string;

  @Column({ name: 'ambiguous_resolved_at', type: 'timestamp', nullable: true })
  ambiguousResolvedAt?: Date;

  /**
   * How many times AmbiguousPaymentService.runAutoResolutionSweep() has
   * asked the PSP about this payment via queryOutcome() and gotten
   * STILL_UNKNOWN back — separate from ambiguousResolvedBy/Reason/At
   * above, which only ever get set by the *manual* admin resolve path.
   * Once this reaches AMBIGUOUS_AUTO_RESOLUTION_MAX_ATTEMPTS the sweep
   * stops touching the payment and leaves it for a human via the
   * existing stale-alert path.
   */
  @Column({ name: 'ambiguous_auto_retry_count', type: 'int', default: 0 })
  ambiguousAutoRetryCount: number;

  /** Normalized AVS/CVV check results from the PSP's authorization response — see `PSPChargeResponse.avsResult`'s docblock. Set once, at authorization time; never updated afterward. */
  @Column({ name: 'avs_result', type: 'varchar', nullable: true })
  avsResult?: string;

  @Column({ name: 'cvv_result', type: 'varchar', nullable: true })
  cvvResult?: string;

  /**
   * This payment's interchange qualification/downgrade outcome — see
   * `PaymentAggregate.recordInterchangeQualification()`'s docblock. Only
   * set once a charge actually captures (immediate or manual), and only
   * when a `binInfo` was available to look a rate up for — same
   * "only present when the needed signal exists" posture as `taxRecord`.
   */
  @Column({ name: 'interchange_qualification', type: 'jsonb', nullable: true })
  interchangeQualification?: Record<string, unknown>;

  /**
   * The SCA exemption claim `evaluateScaExemption()` computed for this
   * charge, requested from the PSP before it was ever called — see
   * `PaymentAggregate.recordScaExemptionRequested()`'s docblock.
   * `scaExemptionReason` is always set once any charge attempt happens
   * (even when `scaExemptionRequested` stays null, meaning no exemption
   * applied), since the reasoning itself is useful for audit regardless
   * of the outcome.
   */
  @Column({ name: 'sca_exemption_requested', type: 'varchar', nullable: true })
  scaExemptionRequested?: string;

  @Column({ name: 'sca_exemption_reason', type: 'varchar', nullable: true })
  scaExemptionReason?: string;

  /** What the PSP actually applied, read from its response — can differ from `scaExemptionRequested` (a PSP's own SCA engine can reject a requested exemption and challenge anyway). */
  @Column({ name: 'sca_exemption_indicator', type: 'varchar', nullable: true })
  scaExemptionIndicator?: string;

  /**
   * Whether this authorization used a real network token (Visa VTS /
   * Mastercard MDES) rather than the raw PAN — see
   * `PSPChargeResponse.networkTokenized`'s docblock for the real
   * per-PSP wire shape this is read from. Nullable rather than
   * defaulting to `false`: undefined means "the PSP never told us
   * either way" (e.g. Adyen's additionalData opt-in wasn't enabled),
   * which is a different fact from "confirmed not network-tokenized."
   */
  @Column({ name: 'network_tokenized', type: 'boolean', nullable: true })
  networkTokenized?: boolean;

  /**
   * Whether this authorization came from a wallet (Apple Pay/Google
   * Pay) rather than a typed-in card — see
   * `PSPChargeResponse.paymentMethodType`'s docblock. Unlike
   * `networkTokenized`, nullable here only because an authorization
   * that never reached a card charge at all (e.g. REQUIRES_ACTION) has
   * nothing to read this from — not because of a per-PSP opt-in gate.
   */
  @Column({ name: 'payment_method_type', type: 'varchar', nullable: true })
  paymentMethodType?: string;

  /**
   * Which `evaluateFraudSignals()` rules fired (e.g.
   * `DEVICE_VELOCITY_FIVEMIN_HIGH`, `HEADLESS_BROWSER_SUSPECTED`) — stored
   * independently of `riskScore` so an auditor can see *why*, beyond just
   * the blended number. See `PaymentAggregate._fraudSignalFlags`'s own
   * docblock for why this is still independently recorded even though
   * (unlike `pspRiskSignal`) its score contribution is blended in.
   */
  @Column({ name: 'fraud_signal_flags', type: 'jsonb', nullable: true })
  fraudSignalFlags?: string[];

  /**
   * Visibility/audit marker only — true when `binInfo` indicated a US
   * debit card at creation time. See
   * `PaymentAggregate._durbinDebitCnpInScope`'s own docblock: never read
   * by any routing decision, exists so a compliance report doesn't have
   * to re-derive this from `binInfo`'s raw JSONB blob on every query.
   * Nullable because a payment with no `binInfo` (e.g. a subscription
   * renewal) has nothing to compute this from.
   */
  @Column({ name: 'durbin_debit_cnp_in_scope', type: 'boolean', nullable: true })
  @Index()
  durbinDebitCnpInScope?: boolean;

  /**
   * Consumer-facing card-fee add-on, in the same currency as
   * `amountMinorUnits`/`currencyCode` (surcharge never carries its own
   * currency — see `ChargePaymentDto.surchargeAmount`'s own docblock).
   * Nullable because most payments have no surcharge at all — it's not
   * gated per PSP. See `PaymentAggregate._surchargeAmount`'s own
   * docblock for the full booking/scope rationale.
   */
  @Column({ name: 'surcharge_amount_minor_units', type: 'bigint', nullable: true })
  surchargeAmountMinorUnits?: string;

  /** See `PaymentAggregate._surchargeDisclosureAcknowledged`'s own docblock — an attestation rather than a validated fact. */
  @Column({ name: 'surcharge_disclosure_acknowledged', type: 'boolean', nullable: true })
  surchargeDisclosureAcknowledged?: boolean;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
