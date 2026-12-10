import { Money } from '../value-objects/money.vo';
import { PaymentStatus, assertValidTransition } from '../value-objects/payment-status.vo';
import { BinInfo, CardType } from '../value-objects/bin-info.vo';
import { DomainEvent } from '../events/domain-event.base';
import { classifyDeclineCode, DeclineCategory } from '../services/decline-code-classifier';
import { AvsResult, CvvResult, InterchangeQualificationResult } from '../services/interchange-qualification';
import { ScaExemptionType } from '../services/sca-exemption';
import {
  PaymentIntentCreatedEvent,
  PaymentChargedEvent,
  PaymentFailedEvent,
  PaymentAmbiguousEvent,
  PaymentRequiresActionEvent,
  PaymentRefundedEvent,
  PaymentDisputedEvent,
  PaymentStatusChangedEvent,
} from '../events/payment.events';

export type PSPProvider = 'STRIPE' | 'ADYEN' | 'PAYPAL' | 'CHASE';

export interface PaymentMetadata {
  merchantId: string;
  customerId?: string;
  orderId?: string;
  description?: string;
  statementDescriptor?: string;
  metadata?: Record<string, string>;
}

export type PaymentInitiator = 'human' | 'agent';

export interface ThreeDSResult {
  authenticated: boolean;
  eci?: string;
  cavv?: string;
  xid?: string;
  version?: string;
  challengeCompleted?: boolean;
}

export interface RefundRecord {
  refundId: string;
  amount: Money;
  reason: string;
  createdAt: Date;
  pspRefundId?: string;
}

export interface CaptureRecord {
  captureId: string;
  amount: Money;
  createdAt: Date;
  pspCaptureId?: string;
}

export interface SettlementConversion {
  currency: string;
  rate: number;
  provider: string;
}

/**
 * A cross-border audit record, distinct from a tax calculation — see
 * `src/modules/payment/domain/services/tax-record.ts`'s docblock for why
 * `jurisdictionBasis` is pinned to `'card-issuing-country'` (the only
 * signal already available at charge time, and a deliberately simplified
 * stand-in for real tax nexus determination).
 */
export interface TaxRecord {
  jurisdiction: string;
  jurisdictionBasis: 'card-issuing-country';
  collectedAmountMinorUnits: string;
  currencyCode: string;
  capturedAt: string;
}

/**
 * Domain-owned mirror of `PSPRiskSignal` (ports/outbound/psp-adapter.port.ts)
 * — structurally identical, kept as a separate type because the domain
 * layer doesn't depend on the ports layer (the reverse already holds:
 * `PSPProvider` is defined here and *ports* import it, never the other way
 * around). `PaymentMapper`/`PaymentCheckoutSaga` translate between the
 * two at the boundary. See `markSucceeded()`/`requiresCapture()`/
 * `markFailed()`'s shared docblock on why this is stored *alongside*
 * `riskScore` rather than blended into it.
 */
export interface PspRiskSignal {
  riskLevel?: 'normal' | 'elevated' | 'highest';
  riskScore?: number;
}

export interface PaymentSplit {
  merchantId: string;
  amount: Money;
  // Present when this recipient had their own settlementCurrency at
  // charge time — independent of this payment's own top-level
  // `settlementConversion` (see that field's docblock). Replayed rather than
  // recomputed on refund — see LedgerOutboxEvent.createRefundEntries().
  settlementConversion?: SettlementConversion;
}

/**
 * Payment Aggregate Root
 * Central domain entity encapsulating all payment lifecycle logic.
 * Enforces invariants and emits domain events.
 */
export class PaymentAggregate {
  private _domainEvents: DomainEvent[] = [];

  private constructor(
    private readonly _id: string,
    private _amount: Money,
    private _status: PaymentStatus,
    private readonly _idempotencyKey: string,
    private readonly _metadata: PaymentMetadata,
    private readonly _binInfo?: BinInfo,
    private _pspProvider?: PSPProvider,
    private _pspTransactionId?: string,
    private _pspRawResponse?: Record<string, unknown>,
    private _riskScore?: number,
    private _pspRiskSignal?: PspRiskSignal,
    private _threeDSResult?: ThreeDSResult,
    private _refunds: RefundRecord[] = [],
    private _captures: CaptureRecord[] = [],
    private _failureReason?: string,
    private _failureCode?: string,
    private readonly _createdAt: Date = new Date(),
    private _updatedAt: Date = new Date(),
    private _settlementConversion?: SettlementConversion,
    private _splits?: PaymentSplit[],
    private _ambiguousResolvedBy?: string,
    private _ambiguousResolvedReason?: string,
    private _ambiguousResolvedAt?: Date,
    private _ambiguousAutoRetryCount: number = 0,
    private _taxRecord?: TaxRecord,
    private _delegationId?: string,
    private _initiatedBy: PaymentInitiator = 'human',
    private _avsResult?: AvsResult,
    private _cvvResult?: CvvResult,
    private _interchangeQualification?: InterchangeQualificationResult,
    private _scaExemptionRequested?: ScaExemptionType,
    private _scaExemptionReason?: string,
    private _scaExemptionIndicator?: ScaExemptionType,
    private _networkTokenized?: boolean,
    private _paymentMethodType?: 'card' | 'wallet',
    /**
     * Which specific `evaluateFraudSignals()` rules fired (e.g.
     * `DEVICE_VELOCITY_FIVEMIN_HIGH`, `HEADLESS_BROWSER_SUSPECTED`) —
     * recorded independently of the blended `_riskScore`, same "don't
     * blend away the ability to audit *why*" posture as `_pspRiskSignal`,
     * even though (unlike `_pspRiskSignal`) this signal's *score*
     * contribution genuinely is blended into `_riskScore` — see
     * `calculateRiskScore()`'s own docblock for why those are different
     * decisions.
     */
    private _fraudSignalFlags?: string[],
    /**
     * Visibility/audit marker only — never read by any routing decision.
     * `true` when `binInfo` was known at creation time and indicated a US
     * debit card (`country === 'US' && cardType === CardType.DEBIT`);
     * `undefined` when no `binInfo` was available (e.g. a subscription
     * renewal charge). The actual Durbin Amendment / Regulation II
     * dual-network routing obligation falls on the card issuer and the
     * PSP's own processing stack, outside this platform entirely — see
     * `ledger-and-settlement.md`'s smart-routing section. This field
     * exists so a compliance report can find which payments fall in
     * scope without re-deriving it from `binInfo`'s raw JSONB blob.
     */
    private readonly _durbinDebitCnpInScope?: boolean,
    /**
     * Consumer-facing card-fee add-on, on top of `_amount` — set once at
     * `create()` time, never amended afterward (unlike `_splits`/
     * `_settlementConversion`, which can be re-resolved on a 3DS detour).
     * Booking happens in `LedgerOutboxEvent.createChargeEntries()`'s
     * `surcharge` param: inflates the `PSP_SETTLEMENT` debit, books as its
     * own `MERCHANT` credit, entirely outside `_amount`'s
     * fee/reserve/split flow. See `ChargePaymentDto.surchargeAmount`'s own
     * docblock and `docs/business-domain/ledger-and-settlement.md`'s
     * surcharge section — including why refund interaction with surcharge
     * is out of scope, and why this is only ever set when `captureMethod`
     * is `"automatic"` (`PaymentController.charge()` rejects the manual +
     * surcharge combination up front, same posture as `splits`).
     */
    private readonly _surchargeAmount?: Money,
    /**
     * Whether the caller attested that Visa/Mastercard surcharge
     * disclosure happened before this charge — this backend has no
     * checkout UI of its own to verify disclosure content against, so
     * this is a recorded attestation rather than a validated fact. See
     * `domain/services/surcharge.ts`'s `validateSurcharge()` for where
     * this gates the charge (a surcharge with this unset or `false` is
     * always rejected, regardless of amount).
     */
    private readonly _surchargeDisclosureAcknowledged?: boolean,
  ) {}

  // ─── Factory Methods ────────────────────────────────────────────────────────

  static create(params: {
    id: string;
    amount: Money;
    idempotencyKey: string;
    metadata: PaymentMetadata;
    binInfo?: BinInfo;
    /** Real, indexed attribution columns — see PaymentEntity.delegationId's docblock for why this replaced the old free-form `metadata.metadata` bag. */
    delegationId?: string;
    initiatedBy?: PaymentInitiator;
    surchargeAmount?: Money;
    surchargeDisclosureAcknowledged?: boolean;
  }): PaymentAggregate {
    const payment = new PaymentAggregate(
      params.id,
      params.amount,
      PaymentStatus.PENDING,
      params.idempotencyKey,
      params.metadata,
      params.binInfo,
      undefined, // pspProvider
      undefined, // pspTransactionId
      undefined, // pspRawResponse
      undefined, // riskScore
      undefined, // pspRiskSignal
      undefined, // threeDSResult
      undefined, // refunds
      undefined, // captures
      undefined, // failureReason
      undefined, // failureCode
      undefined, // createdAt
      undefined, // updatedAt
      undefined, // settlementConversion
      undefined, // splits
      undefined, // ambiguousResolvedBy
      undefined, // ambiguousResolvedReason
      undefined, // ambiguousResolvedAt
      undefined, // ambiguousAutoRetryCount
      undefined, // taxRecord
      params.delegationId,
      params.initiatedBy ?? 'human',
      undefined, // avsResult
      undefined, // cvvResult
      undefined, // interchangeQualification
      undefined, // scaExemptionRequested
      undefined, // scaExemptionReason
      undefined, // scaExemptionIndicator
      undefined, // networkTokenized
      undefined, // paymentMethodType
      undefined, // fraudSignalFlags
      params.binInfo ? params.binInfo.country === 'US' && params.binInfo.cardType === CardType.DEBIT : undefined,
      params.surchargeAmount,
      params.surchargeDisclosureAcknowledged,
    );

    payment.addDomainEvent(
      new PaymentIntentCreatedEvent(
        params.id,
        params.metadata.merchantId,
        params.amount.amountMinorUnits.toString(),
        params.amount.currency.code,
        params.idempotencyKey,
      ),
    );

    return payment;
  }

  static reconstitute(params: {
    id: string;
    amount: Money;
    status: PaymentStatus;
    idempotencyKey: string;
    metadata: PaymentMetadata;
    binInfo?: BinInfo;
    pspProvider?: PSPProvider;
    pspTransactionId?: string;
    pspRawResponse?: Record<string, unknown>;
    riskScore?: number;
    pspRiskSignal?: PspRiskSignal;
    threeDSResult?: ThreeDSResult;
    refunds?: RefundRecord[];
    captures?: CaptureRecord[];
    failureReason?: string;
    failureCode?: string;
    createdAt?: Date;
    updatedAt?: Date;
    settlementConversion?: SettlementConversion;
    splits?: PaymentSplit[];
    ambiguousResolvedBy?: string;
    ambiguousResolvedReason?: string;
    ambiguousResolvedAt?: Date;
    ambiguousAutoRetryCount?: number;
    taxRecord?: TaxRecord;
    delegationId?: string;
    initiatedBy?: PaymentInitiator;
    avsResult?: AvsResult;
    cvvResult?: CvvResult;
    interchangeQualification?: InterchangeQualificationResult;
    scaExemptionRequested?: ScaExemptionType;
    scaExemptionReason?: string;
    scaExemptionIndicator?: ScaExemptionType;
    networkTokenized?: boolean;
    paymentMethodType?: 'card' | 'wallet';
    fraudSignalFlags?: string[];
    durbinDebitCnpInScope?: boolean;
    surchargeAmount?: Money;
    surchargeDisclosureAcknowledged?: boolean;
  }): PaymentAggregate {
    return new PaymentAggregate(
      params.id,
      params.amount,
      params.status,
      params.idempotencyKey,
      params.metadata,
      params.binInfo,
      params.pspProvider,
      params.pspTransactionId,
      params.pspRawResponse,
      params.riskScore,
      params.pspRiskSignal,
      params.threeDSResult,
      params.refunds ?? [],
      params.captures ?? [],
      params.failureReason,
      params.failureCode,
      params.createdAt ?? new Date(),
      params.updatedAt ?? new Date(),
      params.settlementConversion,
      params.splits,
      params.ambiguousResolvedBy,
      params.ambiguousResolvedReason,
      params.ambiguousResolvedAt,
      params.ambiguousAutoRetryCount ?? 0,
      params.taxRecord,
      params.delegationId,
      params.initiatedBy ?? 'human',
      params.avsResult,
      params.cvvResult,
      params.interchangeQualification,
      params.scaExemptionRequested,
      params.scaExemptionReason,
      params.scaExemptionIndicator,
      params.networkTokenized,
      params.paymentMethodType,
      params.fraudSignalFlags,
      params.durbinDebitCnpInScope,
      params.surchargeAmount,
      params.surchargeDisclosureAcknowledged,
    );
  }

  // ─── Domain Behaviors ───────────────────────────────────────────────────────

  startProcessing(pspProvider: PSPProvider): void {
    assertValidTransition(this._status, PaymentStatus.PROCESSING);
    this._pspProvider = pspProvider;
    this.transitionTo(PaymentStatus.PROCESSING);
  }

  requiresAction(actionUrl: string, riskScore: number, pspTransactionId?: string): void {
    assertValidTransition(this._status, PaymentStatus.REQUIRES_ACTION);
    this._riskScore = riskScore;
    // Only set when the PSP actually returned one (i.e. charge() was called
    // and it responded 'requires_action'). The pre-emptive, risk-score-based
    // 3DS branch in the saga returns REQUIRES_ACTION *before* ever calling
    // the PSP, so there's no id yet in that case — a later webhook can't
    // resolve that payment by pspTransactionId until the client completes
    // the challenge and a real charge is attempted.
    if (pspTransactionId) {
      this._pspTransactionId = pspTransactionId;
    }
    this.transitionTo(PaymentStatus.REQUIRES_ACTION);
    this.addDomainEvent(new PaymentRequiresActionEvent(this._id, actionUrl, riskScore));
  }

  completeThreeDS(result: ThreeDSResult): void {
    assertValidTransition(this._status, PaymentStatus.PROCESSING);
    this._threeDSResult = result;
    this.transitionTo(PaymentStatus.PROCESSING);
  }

  /**
   * Authorization succeeded but funds haven't been captured yet
   * (`captureMethod: 'manual'`). The PSP transaction id is recorded now so
   * the capture/cancel API can reference it.
   */
  requiresCapture(
    pspTransactionId: string,
    pspRawResponse?: Record<string, unknown>,
    pspRiskSignal?: PspRiskSignal,
    avsResult?: AvsResult,
    cvvResult?: CvvResult,
    scaExemptionIndicator?: ScaExemptionType,
    networkTokenized?: boolean,
    paymentMethodType?: 'card' | 'wallet',
  ): void {
    assertValidTransition(this._status, PaymentStatus.REQUIRES_CAPTURE);
    this._pspTransactionId = pspTransactionId;
    this._pspRawResponse = pspRawResponse;
    this._pspRiskSignal = pspRiskSignal;
    // Recorded now (authorization time) rather than re-derived later —
    // whatever capture eventually completes this authorization (possibly
    // days later, see SETTLEMENT_WINDOW_HOURS) reads these back via
    // avsResult/cvvResult getters to run
    // evaluateInterchangeQualification(), since that's the only point
    // this check result was ever actually returned by the PSP.
    this._avsResult = avsResult;
    this._cvvResult = cvvResult;
    this._scaExemptionIndicator = scaExemptionIndicator;
    if (networkTokenized !== undefined) this._networkTokenized = networkTokenized;
    if (paymentMethodType !== undefined) this._paymentMethodType = paymentMethodType;
    this.transitionTo(PaymentStatus.REQUIRES_CAPTURE);
  }

  /**
   * Records one capture against a REQUIRES_CAPTURE/PARTIALLY_CAPTURED
   * authorization. `amount` is the increment being captured *now*, never a
   * running total — multiple calls are expected for split
   * shipment/partial-fulfillment billing. Only transitions to SUCCEEDED
   * once the sum of all captures reaches the full authorized amount;
   * otherwise stays PARTIALLY_CAPTURED so a later call can capture the
   * rest. Returns whether this call completed the authorization.
   */
  recordCapture(params: {
    captureId: string;
    amount: Money;
    pspTransactionId: string;
    pspRawResponse?: Record<string, unknown>;
  }): boolean {
    if (this._status !== PaymentStatus.REQUIRES_CAPTURE && this._status !== PaymentStatus.PARTIALLY_CAPTURED) {
      throw new Error(`Cannot capture payment in status: ${this._status}`);
    }

    const newTotal = this.totalCaptured.add(params.amount);
    if (newTotal.isGreaterThan(this._amount)) {
      throw new Error(
        `Capture amount ${params.amount.toString()} exceeds remaining capturable amount ${this.remainingCapturable.toString()}`,
      );
    }

    this._captures.push({
      captureId: params.captureId,
      amount: params.amount,
      createdAt: new Date(),
      pspCaptureId: params.pspTransactionId,
    });
    this._pspTransactionId = params.pspTransactionId;
    this._pspRawResponse = params.pspRawResponse;

    const isFullyCaptured = newTotal.equals(this._amount);
    this.transitionTo(isFullyCaptured ? PaymentStatus.SUCCEEDED : PaymentStatus.PARTIALLY_CAPTURED);

    if (isFullyCaptured) {
      this.addDomainEvent(
        new PaymentChargedEvent(
          this._id,
          params.pspTransactionId,
          this._pspProvider!,
          this._amount.amountMinorUnits.toString(),
          this._amount.currency.code,
        ),
      );
    }

    return isFullyCaptured;
  }

  /**
   * `pspRiskSignal` (Stripe Radar's outcome, Adyen's fraudResult — see
   * `PspRiskSignal`'s own docblock) is stored *alongside* `riskScore`,
   * deliberately not blended into it: `riskScore` is computed and acted
   * on (3DS-skip, the human-approval-hold threshold — see
   * `calculateRiskScore()`) *before* the PSP is ever called, so there is
   * no "additional input" to feed it at that point — the PSP signal
   * doesn't exist yet. Retroactively folding it into `riskScore` here,
   * after the fact, would silently change a value several existing
   * callers already treat as "the pre-charge decision score" (e.g.
   * `PaymentCheckoutSaga`'s returned `riskScore`, asserted on directly
   * in `agent-risk-scoring.e2e-spec.ts`/`charge-approval.e2e-spec.ts`)
   * without those callers asking for that. This field is the honest
   * "recorded for visibility, with no decisioning role yet" posture this
   * codebase already uses for `ambiguousRiskFlagged` — a real
   * integration into risk tiering or the approval threshold is future
   * work that this plumbing pass deliberately doesn't attempt.
   */
  markSucceeded(
    pspTransactionId: string,
    pspRawResponse?: Record<string, unknown>,
    pspRiskSignal?: PspRiskSignal,
    avsResult?: AvsResult,
    cvvResult?: CvvResult,
    scaExemptionIndicator?: ScaExemptionType,
    networkTokenized?: boolean,
    paymentMethodType?: 'card' | 'wallet',
  ): void {
    assertValidTransition(this._status, PaymentStatus.SUCCEEDED);
    this._pspTransactionId = pspTransactionId;
    this._pspRawResponse = pspRawResponse;
    this._pspRiskSignal = pspRiskSignal;
    if (avsResult) this._avsResult = avsResult;
    if (cvvResult) this._cvvResult = cvvResult;
    if (scaExemptionIndicator) this._scaExemptionIndicator = scaExemptionIndicator;
    if (networkTokenized !== undefined) this._networkTokenized = networkTokenized;
    if (paymentMethodType !== undefined) this._paymentMethodType = paymentMethodType;
    this.transitionTo(PaymentStatus.SUCCEEDED);
    this.addDomainEvent(
      new PaymentChargedEvent(
        this._id,
        pspTransactionId,
        this._pspProvider!,
        this._amount.amountMinorUnits.toString(),
        this._amount.currency.code,
      ),
    );
  }

  /**
   * `pspProvider`, when passed, overrides `_pspProvider` before recording
   * the failure — needed because `_pspProvider` is only ever set by
   * `startProcessing()` at the *first* attempt; a charge that falls back
   * to a second PSP provider and is declined there would otherwise record
   * this failure against the wrong provider, which `declineCategory`
   * below depends on to classify it correctly (Stripe and Adyen use
   * disjoint decline-code vocabularies — see decline-code-classifier.ts).
   */
  markFailed(reason: string, errorCode?: string, pspProvider?: PSPProvider, pspRiskSignal?: PspRiskSignal): void {
    assertValidTransition(this._status, PaymentStatus.FAILED);
    if (pspProvider) this._pspProvider = pspProvider;
    this._failureReason = reason;
    this._failureCode = errorCode;
    if (pspRiskSignal) this._pspRiskSignal = pspRiskSignal;
    this.transitionTo(PaymentStatus.FAILED);
    this.addDomainEvent(new PaymentFailedEvent(this._id, reason, errorCode));
  }

  markAmbiguous(reason: string, errorCode?: string): void {
    assertValidTransition(this._status, PaymentStatus.AMBIGUOUS);
    this._failureReason = reason;
    this._failureCode = errorCode;
    this.transitionTo(PaymentStatus.AMBIGUOUS);
    this.addDomainEvent(new PaymentAmbiguousEvent(this._id, reason, this._pspProvider));
  }

  /**
   * Records who resolved an AMBIGUOUS payment and why — a manual admin
   * override of financial state (see AmbiguousPaymentService) rather than a
   * status transition itself, so this is called alongside
   * markSucceeded()/markFailed() rather than instead of them. Deliberately
   * separate fields from failureReason/failureCode above: those are
   * written by real PSP declines too, and conflating an operator's audit
   * note into a field also used for that would make it ambiguous later
   * which kind of event actually produced a given FAILED payment's
   * reason.
   */
  recordManualAmbiguousResolution(resolvedBy: string, reason: string): void {
    this._ambiguousResolvedBy = resolvedBy;
    this._ambiguousResolvedReason = reason;
    this._ambiguousResolvedAt = new Date();
  }

  /**
   * One attempt of the automated sweep (AmbiguousPaymentService.
   * runAutoResolutionSweep()) asked the PSP about this payment via
   * queryOutcome() and got STILL_UNKNOWN back — not a status transition,
   * just a counter so the sweep can stop retrying once
   * AMBIGUOUS_AUTO_RESOLUTION_MAX_ATTEMPTS is reached and leave the
   * payment for a human via the existing stale-alert path instead.
   */
  incrementAmbiguousAutoRetryCount(): void {
    this._ambiguousAutoRetryCount++;
  }

  cancel(): void {
    assertValidTransition(this._status, PaymentStatus.CANCELLED);
    this.transitionTo(PaymentStatus.CANCELLED);
  }

  refund(params: { refundId: string; amount: Money; reason: string; pspRefundId?: string }): void {
    if (this._status !== PaymentStatus.SUCCEEDED && this._status !== PaymentStatus.PARTIALLY_REFUNDED) {
      throw new Error(`Cannot refund payment in status: ${this._status}`);
    }

    const totalRefunded = this._refunds.reduce((sum, r) => sum.add(r.amount), Money.zero(this._amount.currency.code));

    const newTotal = totalRefunded.add(params.amount);
    if (newTotal.isGreaterThan(this._amount)) {
      throw new Error(`Refund amount ${params.amount.toString()} exceeds remaining refundable amount`);
    }

    this._refunds.push({
      refundId: params.refundId,
      amount: params.amount,
      reason: params.reason,
      createdAt: new Date(),
      pspRefundId: params.pspRefundId,
    });

    const isFullRefund = newTotal.equals(this._amount);
    const newStatus = isFullRefund ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;
    this.transitionTo(newStatus);

    this.addDomainEvent(
      new PaymentRefundedEvent(
        this._id,
        params.refundId,
        params.amount.amountMinorUnits.toString(),
        params.amount.currency.code,
        params.reason,
      ),
    );
  }

  /**
   * Records a chargeback/dispute reported by the PSP via webhook.
   * Valid from SUCCEEDED or PARTIALLY_REFUNDED (a payment can't be disputed
   * before it charged, but a partial refund doesn't prevent a chargeback on
   * what's left — a normal real-world sequence rather than an edge case).
   */
  markDisputed(reason?: string): void {
    assertValidTransition(this._status, PaymentStatus.DISPUTED);
    this.transitionTo(PaymentStatus.DISPUTED);
    this.addDomainEvent(new PaymentDisputedEvent(this._id, reason));
  }

  /**
   * The PSP/card network's final decision on a dispute (see the Dispute
   * aggregate — this only updates payment status/ledger-relevant state, the
   * dispute's own record lives separately).
   */
  resolveDispute(outcome: 'WON' | 'LOST'): void {
    if (outcome === 'WON') {
      // Restore whichever pre-dispute state this came from — SUCCEEDED if
      // nothing had been refunded yet, PARTIALLY_REFUNDED if it had.
      // Hardcoding SUCCEEDED here would silently erase real refund history
      // for a payment that was PARTIALLY_REFUNDED before the dispute
      // started. totalRefunded is derived from `_refunds` and unaffected by
      // the dispute itself, so it's a safe way to tell the two cases apart
      // without needing a separate "status before dispute" field.
      const restoreTo = this.totalRefunded.isZero() ? PaymentStatus.SUCCEEDED : PaymentStatus.PARTIALLY_REFUNDED;
      assertValidTransition(this._status, restoreTo);
      this.transitionTo(restoreTo);
      return;
    }
    // LOST: economically identical to a full, merchant-uninitiated refund —
    // the card network claws the funds back regardless of what the merchant
    // wants. Recorded via the same RefundRecord/refunds[] mechanism a normal
    // reuses the same refund machinery (no separate code path) so totalRefunded/
    // remainingRefundable stay accurate no matter why the money left.
    //
    // Amount is `remainingRefundable` rather than the full `_amount` — a dispute
    // that started from a PARTIALLY_REFUNDED payment already has some of
    // `_amount` accounted for in `_refunds`; pushing the full amount again
    // here would double-count the already-refunded portion. For a dispute
    // that started from SUCCEEDED (nothing refunded yet), remainingRefundable
    // equals the full amount anyway, so this is a strict generalization rather than
    // a behavior change for that case.
    assertValidTransition(this._status, PaymentStatus.REFUNDED);
    this._refunds.push({
      refundId: `dispute-lost-${this._id}`,
      amount: this.remainingRefundable,
      reason: 'dispute_lost',
      createdAt: new Date(),
    });
    this.transitionTo(PaymentStatus.REFUNDED);
  }

  /**
   * Records the FX rate actually applied to this payment's merchant payout
   * leg, the first time (charge or capture) it was settlement-converted —
   * called by whichever ledger-booking call site's
   * ChargeLedgerParamsResolverService.resolve() returned a
   * settlementConversion. Deliberately recorded once and never overwritten
   * on a later capture of the same payment: a partial-capture payment's
   * settlement currency doesn't change between captures, and even if it
   * did, refunds/dispute losses need one consistent rate to replay instead of
   * whatever the merchant's settlement currency happens to be *right now*.
   *
   * This is what lets refund()/a lost dispute convert their clawback
   * amount using the *original* charge-time rate rather than a fresh one
   * — refunding the same money back at a different rate than it was paid
   * out at would either shortchange the merchant or claw back more than
   * they actually received. See LedgerOutboxEvent.createRefundEntries()'s
   * settlementConversion param.
   */
  recordSettlementConversion(conversion: SettlementConversion): void {
    if (this._settlementConversion) return;
    this._settlementConversion = conversion;
  }

  /**
   * Records a cross-border tax audit record — same "record once, never
   * overwritten" posture as recordSettlementConversion() above, and for
   * the same reason: a later capture of an already-cross-border payment
   * shouldn't produce a second, possibly-different jurisdiction call for
   * money that was already collected under the first one.
   */
  recordTaxRecord(record: TaxRecord): void {
    if (this._taxRecord) return;
    this._taxRecord = record;
  }

  /**
   * Records the marketplace `splits` this payment was charged with, the
   * first time (charge or capture) it had any — same "record once, never
   * overwritten" posture as recordSettlementConversion() above, and for
   * the same reason: a refund or lost dispute needs to replay the
   * *original* split ratios, never whatever this payment's splits happen to
   * be reasoned about later (there's no way to change them after the
   * charge anyway, but future-proofing the invariant costs nothing). See
   * LedgerOutboxEvent.createRefundEntries()'s splits param for how a
   * refund/dispute-loss clawback proportions itself against these.
   */
  recordSplits(splits: PaymentSplit[]): void {
    if (this._splits) return;
    if (splits.length === 0) return;
    this._splits = splits;
  }

  /**
   * Overwrites each split's `settlementConversion` with whatever was
   * actually used to book this charge's ledger entries — called exactly
   * once, at the moment a charge is *actually* confirmed successful
   * (immediate capture, or a 3DS-deferred webhook confirmation), from
   * whichever call site's `ChargeLedgerParamsResolverService.resolve()`
   * produced the `splits` that went into `LedgerOutboxEvent.
   * createChargeEntries()`.
   *
   * `recordSplits()` above already ran earlier, at request time (before
   * the PSP was ever called) — necessary so a 3DS-deferred charge's split
   * *identity* (which recipients, what amounts) survives the detour (see
   * PaymentCheckoutSaga.execute()'s docblock). But each split's FX
   * conversion is resolved fresh every time `resolve()` runs, and a 3DS
   * challenge can take real time to complete — the rate available at
   * request time isn't necessarily the rate available when the charge
   * actually confirms. Without this, `payment.splits` (what refunds/
   * dispute-loss clawbacks replay) could carry a *different* rate than
   * what the ledger was actually booked at. Matches merchantId identity
   * exactly (same recipients/amounts either way — only the FX portion can
   * differ), so this only ever refines, never changes, what `recordSplits()`
   * already established.
   */
  finalizeSplitConversions(bookedSplits: PaymentSplit[]): void {
    if (!this._splits) return;
    this._splits = bookedSplits;
  }

  /**
   * Records this payment's interchange qualification/downgrade outcome
   * (see `evaluateInterchangeQualification()`) — same "record once,
   * never overwritten" posture as `recordSettlementConversion()` above:
   * called exactly once, at the moment a charge is *actually* confirmed
   * captured (`PaymentCheckoutSaga`'s immediate-capture branch, or
   * `PaymentLifecycleService.capture()`'s manual-capture completion),
   * never re-evaluated afterward even if this payment is later refunded
   * or disputed — the interchange cost was already incurred against
   * whatever qualification applied at capture time.
   */
  recordInterchangeQualification(result: InterchangeQualificationResult): void {
    if (this._interchangeQualification) return;
    this._interchangeQualification = result;
  }

  /**
   * Records the SCA exemption claim `evaluateScaExemption()` computed
   * for this charge, *before* the PSP is ever called — distinct from
   * `_scaExemptionIndicator` (what the PSP actually applied, read from
   * its response at `markSucceeded()`/`requiresCapture()` time). The two
   * can legitimately differ: a PSP's own SCA engine can reject a
   * requested LOW_VALUE/TRANSACTION_RISK_ANALYSIS exemption and
   * challenge anyway. Record-once, same posture as
   * `recordInterchangeQualification()` above — one claim per charge
   * attempt, immune to being overwritten by a retry against a different PSP.
   */
  recordScaExemptionRequested(exemption: ScaExemptionType | undefined, reason: string): void {
    if (this._scaExemptionReason) return;
    this._scaExemptionRequested = exemption;
    this._scaExemptionReason = reason;
  }

  // ─── Risk Assessment ────────────────────────────────────────────────────────

  /**
   * `agentContext` is only ever populated for an agent-initiated charge
   * (see PaymentCheckoutSaga's Step 2) — a human charge always calls this
   * with no argument, identical to this method's behavior before these
   * two signals existed. Deliberately NOT "high frequency = suspicious"
   * the way a human charge is implicitly treated elsewhere — an agent
   * repeatedly charging a merchant it already has a track record with
   * (e.g. a subscription-like recurring purchase) is normal for an agent
   * in a way it wouldn't be for a walk-up human customer; what's actually
   * risk-relevant is novelty and budget pressure *relative to this
   * delegation's own history*, rather than absolute call volume:
   * - `isFirstChargeToMerchant`: this delegation has never charged this
   *   merchant before — no track record to judge "is this normal for
   *   this pairing" against yet.
   * - `percentOfRemainingMonthlyBudget`: this charge alone consumes a
   *   large share of what's left in the delegation's rolling monthly
   *   budget (`SpendPolicy.monthlyLimit`/`Delegation.currentMonthSpent`)
   *   — a single charge that nearly exhausts the month's budget is worth
   *   flagging even if it's within the hard per-transaction limit.
   *
   * `fraudSignals` is unrelated to `agentContext` above — it applies to
   * every charge (human or agent), beyond just delegation-initiated ones.
   * Unlike `pspRiskSignal` (see that field's own docblock), velocity/
   * device-fingerprint signals genuinely are available *before* the PSP
   * is ever called — a client-supplied device fingerprint ID arrives with
   * the charge request itself, and velocity is this platform's own data —
   * so `FraudSignalResolverService` resolves them and the saga passes the
   * result in here, the same "pre-computed by the caller, this method
   * just adds it in" shape as `agentContext`. The score contribution IS
   * blended into `_riskScore` (unlike `pspRiskSignal`'s deliberately
   * separate posture) — but which specific rules fired is still recorded
   * independently on `_fraudSignalFlags`, so an auditor isn't left with
   * only the blended number.
   */
  calculateRiskScore(
    agentContext?: {
      isFirstChargeToMerchant?: boolean;
      /** 0-100 scale — this charge's amount as a percentage of the delegation's remaining monthly budget *before* this charge. */
      percentOfRemainingMonthlyBudget?: number;
    },
    fraudSignals?: { scoreContribution: number; flags: string[] },
  ): number {
    let score = 0;

    // High-value transactions increase risk
    if (this._amount.amount > 10000) score += 30;
    else if (this._amount.amount > 1000) score += 15;

    // European cards require SCA
    if (this._binInfo?.requiresSCA()) score += 20;

    // New merchant increases risk
    // (In real implementation, check merchant history)
    score += 10;

    if (agentContext?.isFirstChargeToMerchant) score += 15;
    if (
      agentContext?.percentOfRemainingMonthlyBudget !== undefined &&
      agentContext.percentOfRemainingMonthlyBudget >= 50
    ) {
      score += 15;
    }

    if (fraudSignals) {
      score += fraudSignals.scoreContribution;
      this._fraudSignalFlags = fraudSignals.flags;
    }

    this._riskScore = Math.min(score, 100);
    return this._riskScore;
  }

  // ─── Private Helpers ────────────────────────────────────────────────────────

  private transitionTo(newStatus: PaymentStatus): void {
    const previousStatus = this._status;
    this._status = newStatus;
    this._updatedAt = new Date();
    this.addDomainEvent(new PaymentStatusChangedEvent(this._id, previousStatus, newStatus));
  }

  private addDomainEvent(event: DomainEvent): void {
    this._domainEvents.push(event);
  }

  // ─── Getters ────────────────────────────────────────────────────────────────

  get id(): string {
    return this._id;
  }
  get amount(): Money {
    return this._amount;
  }
  get status(): PaymentStatus {
    return this._status;
  }
  get idempotencyKey(): string {
    return this._idempotencyKey;
  }
  get metadata(): PaymentMetadata {
    return this._metadata;
  }
  get binInfo(): BinInfo | undefined {
    return this._binInfo;
  }
  get pspProvider(): PSPProvider | undefined {
    return this._pspProvider;
  }
  get pspTransactionId(): string | undefined {
    return this._pspTransactionId;
  }
  get pspRawResponse(): Record<string, unknown> | undefined {
    return this._pspRawResponse;
  }
  get riskScore(): number | undefined {
    return this._riskScore;
  }
  get pspRiskSignal(): PspRiskSignal | undefined {
    return this._pspRiskSignal;
  }
  get fraudSignalFlags(): string[] | undefined {
    return this._fraudSignalFlags;
  }
  /** Visibility/audit marker only — see the constructor param's own docblock. Never read by any routing decision. */
  get durbinDebitCnpInScope(): boolean | undefined {
    return this._durbinDebitCnpInScope;
  }
  get surchargeAmount(): Money | undefined {
    return this._surchargeAmount;
  }
  get surchargeDisclosureAcknowledged(): boolean | undefined {
    return this._surchargeDisclosureAcknowledged;
  }
  get avsResult(): AvsResult | undefined {
    return this._avsResult;
  }
  get cvvResult(): CvvResult | undefined {
    return this._cvvResult;
  }
  get interchangeQualification(): InterchangeQualificationResult | undefined {
    return this._interchangeQualification;
  }
  get scaExemptionRequested(): ScaExemptionType | undefined {
    return this._scaExemptionRequested;
  }
  get scaExemptionReason(): string | undefined {
    return this._scaExemptionReason;
  }
  get scaExemptionIndicator(): ScaExemptionType | undefined {
    return this._scaExemptionIndicator;
  }
  get networkTokenized(): boolean | undefined {
    return this._networkTokenized;
  }
  get paymentMethodType(): 'card' | 'wallet' | undefined {
    return this._paymentMethodType;
  }
  get threeDSResult(): ThreeDSResult | undefined {
    return this._threeDSResult;
  }
  get refunds(): RefundRecord[] {
    return [...this._refunds];
  }
  get captures(): CaptureRecord[] {
    return [...this._captures];
  }
  get failureReason(): string | undefined {
    return this._failureReason;
  }
  get failureCode(): string | undefined {
    return this._failureCode;
  }
  /**
   * Derived rather than persisted — re-runs classifyDeclineCode() against
   * whatever is currently stored, same "derive on read" posture
   * Subscription.canceledByHardDecline uses for the same underlying
   * classification, rather than caching a value that could drift from
   * the classifier's own logic if that logic ever changes.
   */
  get declineCategory(): DeclineCategory {
    return classifyDeclineCode(this._failureCode, this._pspProvider);
  }
  get createdAt(): Date {
    return this._createdAt;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }
  get settlementConversion(): SettlementConversion | undefined {
    return this._settlementConversion;
  }
  get taxRecord(): TaxRecord | undefined {
    return this._taxRecord;
  }
  get delegationId(): string | undefined {
    return this._delegationId;
  }
  get initiatedBy(): PaymentInitiator {
    return this._initiatedBy;
  }
  get splits(): PaymentSplit[] | undefined {
    return this._splits;
  }
  get ambiguousResolvedBy(): string | undefined {
    return this._ambiguousResolvedBy;
  }
  get ambiguousResolvedReason(): string | undefined {
    return this._ambiguousResolvedReason;
  }
  get ambiguousResolvedAt(): Date | undefined {
    return this._ambiguousResolvedAt;
  }
  get ambiguousAutoRetryCount(): number {
    return this._ambiguousAutoRetryCount;
  }

  get totalRefunded(): Money {
    return this._refunds.reduce((sum, r) => sum.add(r.amount), Money.zero(this._amount.currency.code));
  }

  get remainingRefundable(): Money {
    return this._amount.subtract(this.totalRefunded);
  }

  get totalCaptured(): Money {
    return this._captures.reduce((sum, c) => sum.add(c.amount), Money.zero(this._amount.currency.code));
  }

  get remainingCapturable(): Money {
    return this._amount.subtract(this.totalCaptured);
  }

  pullDomainEvents(): DomainEvent[] {
    const events = [...this._domainEvents];
    this._domainEvents = [];
    return events;
  }
}
