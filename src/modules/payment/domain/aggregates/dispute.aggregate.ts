import { Money } from '../value-objects/money.vo';
import { PSPProvider, PaymentInitiator } from './payment.aggregate';
import { DisputeAutoDecision } from '../services/dispute-policy';
import { DisputeEvidence } from '../services/dispute-evidence';

/**
 * `PRE_ARBITRATION`/`ARBITRATION` are reachable **only for Adyen-routed
 * disputes** — confirmed against official API docs rather than assumed: Stripe's
 * own Dispute object `status` enum
 * (`warning_needs_response`/`warning_under_review`/`warning_closed`/
 * `needs_response`/`under_review`/`appeal_needs_response`/
 * `appeal_under_review`/`won`/`lost`/`prevented`) has no equivalent to
 * either state — a Stripe-routed dispute can never reach them, enforced
 * in `openPreArbitration()` below by checking `pspProvider`, instead of
 * being left as a documentation-only expectation. Adyen's Dispute Management API does
 * expose this as a real, actionable stage (`PREARBITRATION_OPEN`, then
 * either `PREARBITRATION_ACCEPTED` — a loss — or `PREARBITRATION_DECLINED`,
 * escalating to `SCHEME_ARBITRATION`).
 */
export type DisputeStatus = 'NEEDS_RESPONSE' | 'UNDER_REVIEW' | 'PRE_ARBITRATION' | 'ARBITRATION' | 'WON' | 'LOST';

// Stripe/Adyen both typically give merchants about a week to respond to a
// dispute before it's auto-decided against them — used here as a
// reasonable, documented default rather than a value either PSP's mock
// webhook actually supplies.
const DEFAULT_RESPONSE_WINDOW_DAYS = 7;

/**
 * Dispute Aggregate
 * A chargeback/dispute reported by a PSP against an already-`SUCCEEDED`
 * payment (see PaymentAggregate.markDisputed()). Tracked as its own record —
 * more than just a payment status flip, because a dispute has a lifecycle of its
 * own — evidence submission, a response deadline, an eventual won/lost
 * outcome — that the payment's own state machine has no room to represent.
 */
export class Dispute {
  private constructor(
    private readonly _id: string,
    private readonly _paymentId: string,
    private readonly _merchantId: string,
    private readonly _pspProvider: PSPProvider,
    private readonly _pspDisputeId: string,
    private readonly _amount: Money,
    private readonly _reason: string | undefined,
    private _status: DisputeStatus,
    private readonly _respondBy: Date,
    private _evidence: string | undefined,
    private readonly _createdAt: Date,
    private _updatedAt: Date,
    private readonly _autoDecision: DisputeAutoDecision | undefined,
    private readonly _delegationId?: string,
    private readonly _initiatedBy?: PaymentInitiator,
    private readonly _merchantRiskTierAtDecision?: 'LOW' | 'MEDIUM' | 'HIGH',
    /** Structured CE3.0-shaped evidence — see dispute-evidence.ts. `undefined` when `submitEvidence()`'s free-text path was used instead (mutually exclusive with `_evidence` — the two are never populated together). */
    private _structuredEvidence?: DisputeEvidence,
    /**
     * Stripe's own `enhanced_eligibility_types` (`visa_compelling_evidence_3`/
     * `mastercard_compliance`/`visa_compliance`) from `charge.dispute.created`
     * — recorded as-is rather than this system re-deriving CE3.0 eligibility
     * itself for a Stripe-routed dispute, since Stripe already computed it.
     * Always `undefined` for an Adyen-routed dispute (Adyen's API has no
     * equivalent field) — see `evaluateCompellingEvidence3Eligibility()`'s
     * own docblock for how the Adyen path determines eligibility instead.
     */
    private _enhancedEligibilityTypes?: string[],
  ) {}

  static create(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    pspProvider: PSPProvider;
    pspDisputeId: string;
    amount: Money;
    reason?: string;
    /** Set once, at creation, by DisputeService.recordDispute() — see dispute-policy.ts. Immutable: an operator's later manual action doesn't retroactively change what the policy originally recommended. */
    autoDecision?: DisputeAutoDecision;
    /** Snapshotted at creation from the disputed Payment — see DisputeEntity.delegationId's docblock for why this is a snapshot rather than a live join. */
    delegationId?: string;
    initiatedBy?: PaymentInitiator;
    /** Audit-only snapshot of the merchant's risk tier at the moment decideAutoDisposition() ran — see dispute-policy.ts's merchantRiskTier param. `undefined` when the merchant had no evaluable tier (same as 'MEDIUM' for the decision itself). */
    merchantRiskTierAtDecision?: 'LOW' | 'MEDIUM' | 'HIGH';
  }): Dispute {
    const now = new Date();
    const respondBy = new Date(now.getTime() + DEFAULT_RESPONSE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    return new Dispute(
      params.id,
      params.paymentId,
      params.merchantId,
      params.pspProvider,
      params.pspDisputeId,
      params.amount,
      params.reason,
      'NEEDS_RESPONSE',
      respondBy,
      undefined,
      now,
      now,
      params.autoDecision,
      params.delegationId,
      params.initiatedBy,
      params.merchantRiskTierAtDecision,
      undefined, // structuredEvidence
      undefined, // enhancedEligibilityTypes
    );
  }

  static reconstitute(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    pspProvider: PSPProvider;
    pspDisputeId: string;
    amount: Money;
    reason?: string;
    status: DisputeStatus;
    respondBy: Date;
    evidence?: string;
    createdAt: Date;
    updatedAt: Date;
    autoDecision?: DisputeAutoDecision;
    delegationId?: string;
    initiatedBy?: PaymentInitiator;
    merchantRiskTierAtDecision?: 'LOW' | 'MEDIUM' | 'HIGH';
    structuredEvidence?: DisputeEvidence;
    enhancedEligibilityTypes?: string[];
  }): Dispute {
    return new Dispute(
      params.id,
      params.paymentId,
      params.merchantId,
      params.pspProvider,
      params.pspDisputeId,
      params.amount,
      params.reason,
      params.status,
      params.respondBy,
      params.evidence,
      params.createdAt,
      params.updatedAt,
      params.autoDecision,
      params.delegationId,
      params.initiatedBy,
      params.merchantRiskTierAtDecision,
      params.structuredEvidence,
      params.enhancedEligibilityTypes,
    );
  }

  /** Representment — submitting free-text evidence to contest the dispute at the PSP. */
  submitEvidence(evidence: string): void {
    if (this._status !== 'NEEDS_RESPONSE') {
      throw new Error(`Cannot submit evidence for dispute in status: ${this._status}`);
    }
    this._evidence = evidence;
    this._status = 'UNDER_REVIEW';
    this._updatedAt = new Date();
  }

  /** Representment — same transition as submitEvidence(), but with CE3.0-shaped structured evidence instead of free text. Mutually exclusive with submitEvidence() on the same dispute: whichever is called first wins the NEEDS_RESPONSE -> UNDER_REVIEW transition, the other then throws like any other call in the wrong status. */
  submitStructuredEvidence(evidence: DisputeEvidence): void {
    if (this._status !== 'NEEDS_RESPONSE') {
      throw new Error(`Cannot submit evidence for dispute in status: ${this._status}`);
    }
    this._structuredEvidence = evidence;
    this._status = 'UNDER_REVIEW';
    this._updatedAt = new Date();
  }

  /**
   * Stripe's `enhanced_eligibility_types` from `charge.dispute.created` —
   * record-once, same posture as `PaymentAggregate.recordInterchangeQualification()`:
   * one claim per dispute, immune to a later retried/redelivered webhook
   * overwriting it.
   */
  recordEnhancedEligibilityTypes(types: string[]): void {
    if (this._enhancedEligibilityTypes) return;
    this._enhancedEligibilityTypes = types;
  }

  /**
   * The issuer declined the merchant's defense and opened pre-arbitration —
   * Adyen's `PREARBITRATION_OPEN` webhook. Guarded to Adyen only (see this
   * file's own `DisputeStatus` docblock) — a Stripe-routed dispute calling
   * this is a bug in the caller (Stripe's webhook payload structurally
   * cannot produce this) rather than a real-world case to handle gracefully.
   */
  openPreArbitration(): void {
    if (this._pspProvider !== 'ADYEN') {
      throw new Error(`openPreArbitration() is only valid for ADYEN disputes, got ${this._pspProvider}`);
    }
    if (this._status !== 'UNDER_REVIEW') {
      throw new Error(`Cannot open pre-arbitration for dispute in status: ${this._status}`);
    }
    this._status = 'PRE_ARBITRATION';
    this._updatedAt = new Date();
  }

  /**
   * The operator's (or Adyen's, on the operator's behalf when not eligible
   * to decide directly) decision on an open pre-arbitration case —
   * `ACCEPT` is an immediate, final loss (Adyen: "results in loss"), same
   * terminal state `resolve('LOST')` reaches; `DECLINE` escalates to
   * `SCHEME_ARBITRATION`, which later resolves to WON/LOST via `resolve()`
   * once Adyen reports the scheme's ruling — this method only handles the
   * decision itself; that later ruling is handled elsewhere.
   */
  decidePreArbitration(decision: 'ACCEPT' | 'DECLINE'): void {
    if (this._status !== 'PRE_ARBITRATION') {
      throw new Error(`Cannot decide pre-arbitration for dispute in status: ${this._status}`);
    }
    this._status = decision === 'ACCEPT' ? 'LOST' : 'ARBITRATION';
    this._updatedAt = new Date();
  }

  /**
   * The PSP/card network's final decision. Reachable directly from
   * NEEDS_RESPONSE too — a dispute can be auto-decided without the merchant
   * ever formally submitting evidence (e.g. it's withdrawn, or the response
   * window lapses).
   */
  resolve(outcome: 'WON' | 'LOST'): void {
    if (this._status === 'WON' || this._status === 'LOST') {
      throw new Error(`Dispute is already resolved: ${this._status}`);
    }
    this._status = outcome;
    this._updatedAt = new Date();
  }

  get id(): string {
    return this._id;
  }
  get paymentId(): string {
    return this._paymentId;
  }
  get merchantId(): string {
    return this._merchantId;
  }
  get pspProvider(): PSPProvider {
    return this._pspProvider;
  }
  get pspDisputeId(): string {
    return this._pspDisputeId;
  }
  get amount(): Money {
    return this._amount;
  }
  get reason(): string | undefined {
    return this._reason;
  }
  get status(): DisputeStatus {
    return this._status;
  }
  get respondBy(): Date {
    return this._respondBy;
  }
  get evidence(): string | undefined {
    return this._evidence;
  }
  get createdAt(): Date {
    return this._createdAt;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }
  get autoDecision(): DisputeAutoDecision | undefined {
    return this._autoDecision;
  }
  get delegationId(): string | undefined {
    return this._delegationId;
  }
  get initiatedBy(): PaymentInitiator | undefined {
    return this._initiatedBy;
  }
  get merchantRiskTierAtDecision(): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
    return this._merchantRiskTierAtDecision;
  }
  get structuredEvidence(): DisputeEvidence | undefined {
    return this._structuredEvidence;
  }
  get enhancedEligibilityTypes(): string[] | undefined {
    return this._enhancedEligibilityTypes;
  }
}
