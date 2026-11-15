import { Injectable, Logger, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DisputePort, FindDisputesFilter } from '../../ports/outbound/dispute.port';
import { PaymentRepositoryPort } from '../../ports/outbound/payment-repository.port';
import { LedgerOutboxPort } from '../../ports/outbound/ledger-outbox.port';
import { PaymentProcessorFactory } from '../../adapters/psp/payment-processor.factory';
import { Dispute } from '../../domain/aggregates/dispute.aggregate';
import { PSPProvider } from '../../domain/aggregates/payment.aggregate';
import { PaymentStatus } from '../../domain/value-objects/payment-status.vo';
import { Money } from '../../domain/value-objects/money.vo';
import { LedgerOutboxEvent } from '../../domain/aggregates/ledger-outbox.aggregate';
import { PaymentMapper } from '../../adapters/persistence/mappers/payment.mapper';
import { RiskTieringService } from './risk-tiering.service';
import {
  decideAutoDisposition,
  autoContestEvidenceFor,
  categorizeDisputeReason,
  decidePreArbitrationAction,
  DEFAULT_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS,
  DEFAULT_LOW_RISK_THRESHOLD_MULTIPLIER,
  DEFAULT_HIGH_RISK_THRESHOLD_MULTIPLIER,
} from '../../domain/services/dispute-policy';
import { DisputeEvidence, evaluateCompellingEvidence3Eligibility } from '../../domain/services/dispute-evidence';

/**
 * Dispute Service
 * Owns the Dispute record's lifecycle (see Dispute aggregate's docblock for
 * why this exists as its own thing, beyond just a PaymentAggregate status
 * flip) and the payment-status/ledger side effects of a dispute resolving.
 *
 * Dispute *creation* is driven by WebhookProcessingService (a PSP telling us
 * a chargeback happened); *resolution* also arrives by webhook (the PSP/card
 * network's decision rather than something this system or the merchant decides).
 * The only thing genuinely operator-initiated here is submitEvidence —
 * everything else is this service reacting to what a PSP reported.
 */
@Injectable()
export class DisputeService {
  private readonly logger = new Logger(DisputeService.name);
  // See dispute-policy.ts's own comment: not FX-normalized, illustrative,
  // uncalibrated against real chargeback win-rate data — this makes it
  // tunable per-deployment without a code change, as opposed to "calibrated" on its
  // own. `ConfigService.get<number>()` doesn't actually cast (see
  // health.controller.ts's own comment on the same gap) — wrap explicitly.
  private readonly autoAcceptThresholdMajorUnits: number;
  private readonly lowRiskThresholdMultiplier: number;
  private readonly highRiskThresholdMultiplier: number;

  constructor(
    private readonly disputePort: DisputePort,
    private readonly paymentRepository: PaymentRepositoryPort,
    private readonly ledgerOutbox: LedgerOutboxPort,
    private readonly processorFactory: PaymentProcessorFactory,
    private readonly dataSource: DataSource,
    private readonly eventEmitter: EventEmitter2,
    private readonly riskTieringService: RiskTieringService,
    configService: ConfigService,
  ) {
    this.autoAcceptThresholdMajorUnits = Number(
      configService.get('DISPUTE_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS', DEFAULT_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS),
    );
    this.lowRiskThresholdMultiplier = Number(
      configService.get('DISPUTE_LOW_RISK_THRESHOLD_MULTIPLIER', DEFAULT_LOW_RISK_THRESHOLD_MULTIPLIER),
    );
    this.highRiskThresholdMultiplier = Number(
      configService.get('DISPUTE_HIGH_RISK_THRESHOLD_MULTIPLIER', DEFAULT_HIGH_RISK_THRESHOLD_MULTIPLIER),
    );
  }

  async recordDispute(params: {
    paymentId: string;
    merchantId: string;
    pspProvider: PSPProvider;
    pspDisputeId: string;
    amount: Money;
    reason?: string;
    /** Stripe's `enhanced_eligibility_types` from `charge.dispute.created` — always undefined for Adyen. See Dispute.recordEnhancedEligibilityTypes()'s own docblock. */
    enhancedEligibilityTypes?: string[];
  }): Promise<Dispute> {
    const existing = await this.disputePort.findByPspDisputeId(params.pspDisputeId);
    if (existing) {
      // PSPs redeliver webhooks at least once — same idempotency posture as
      // WebhookProcessingService's other handlers.
      this.logger.debug(`Duplicate dispute webhook for pspDisputeId=${params.pspDisputeId}, ignoring`);
      return existing;
    }

    // Re-evaluated fresh, right now, rather than reading a persisted tier
    // — RiskTieringService doesn't persist the tier label itself (only
    // the derived reserveBps/reserveHoldDays), so there's nothing to read.
    // Accepts the extra synchronous DB round trip on this webhook path;
    // `evaluateMerchant()` returns `null` for too-small a sample size or
    // an unknown merchant, which decideAutoDisposition() below treats
    // identically to 'MEDIUM' (base threshold, default reason set) — a
    // risk-tier lookup failure should never block recording the dispute.
    const tierResult = await this.riskTieringService.evaluateMerchant(params.merchantId, new Date());
    // See dispute-policy.ts's docblock for the (deliberately simple,
    // illustrative) thresholds. 'CONTEST' actually calls the PSP with a
    // template response right here, immediately, before this dispute is
    // ever visible to an operator; 'ACCEPT'/'MANUAL_REVIEW' are
    // recommendations only — this system has no PSP "accept/close" action
    // to call, so 'ACCEPT' just tells the operator not to bother, it
    // doesn't take an action a human wouldn't otherwise need to.
    const autoDecision = decideAutoDisposition(
      params.amount,
      params.reason,
      this.autoAcceptThresholdMajorUnits,
      tierResult?.tier,
      this.lowRiskThresholdMultiplier,
      this.highRiskThresholdMultiplier,
    );
    // Forced onto master rather than the ambient replica-routed connection — a
    // dispute can arrive (in tests, and in principle in production too)
    // moments after the charge that created this exact payment record,
    // which can lose the race against the replica's ~1s streaming lag and
    // read back a payment that doesn't exist yet. Same class of bug as
    // findMany()'s own docblock above and the several replica-lag fixes
    // elsewhere in this codebase (see docs/technical/ci-cd.md).
    const payment = await this.paymentRepository.findByIdOnMaster(params.paymentId);
    const dispute = Dispute.create({
      id: uuidv4(),
      ...params,
      autoDecision,
      merchantRiskTierAtDecision: tierResult?.tier,
      delegationId: payment?.delegationId,
      initiatedBy: payment?.initiatedBy,
    });

    if (params.enhancedEligibilityTypes) {
      dispute.recordEnhancedEligibilityTypes(params.enhancedEligibilityTypes);
    }

    if (autoDecision === 'CONTEST') {
      const evidence = autoContestEvidenceFor(params.reason);
      try {
        const adapter = this.processorFactory.getAdapter(dispute.pspProvider);
        const result = await adapter.submitDisputeEvidence(dispute.pspDisputeId, evidence);
        if (result.success) {
          // Mutates the in-memory aggregate directly — status ->
          // UNDER_REVIEW — rather than calling this.submitEvidence(id, ...)
          // (which would re-fetch by id, and this dispute hasn't been
          // saved yet at all). Same "act on the object you already have,
          // don't re-fetch" posture ReserveService.release() had to adopt
          // after finding a replica-lag bug doing the opposite.
          dispute.submitEvidence(evidence);
        } else {
          this.logger.warn(
            `Auto-contest evidence submission declined by PSP for dispute ${dispute.id} (${result.errorMessage ?? 'no reason given'}) — leaving for manual review`,
          );
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Auto-contest evidence submission threw for dispute ${dispute.id}: ${msg} — leaving for manual review`,
        );
      }
    }

    await this.disputePort.save(dispute);

    // Structured event, beyond just a log line — DisputeNotificationListener
    // subscribes this to a real per-merchant email/Slack/webhook delivery
    // (see dispute-notification.listener.ts).
    this.eventEmitter.emit('dispute.created', {
      disputeId: dispute.id,
      paymentId: dispute.paymentId,
      merchantId: dispute.merchantId,
      pspProvider: dispute.pspProvider,
      amount: dispute.amount.amount,
      currency: dispute.amount.currency.code,
      reason: dispute.reason,
      autoDecision,
      status: dispute.status,
      respondBy: dispute.respondBy.toISOString(),
    });

    this.logger.warn(
      `New dispute ${dispute.id} for payment ${params.paymentId} (${params.amount.toString()}) — ` +
        `auto-decision=${autoDecision}, status=${dispute.status} — needs a response by ${dispute.respondBy.toISOString()}`,
    );
    return dispute;
  }

  async submitEvidence(disputeId: string, evidence: string): Promise<Dispute> {
    const dispute = await this.disputePort.findById(disputeId);
    if (!dispute) {
      throw new NotFoundException({
        statusCode: 404,
        error: `Dispute ${disputeId} not found`,
        code: 'DISPUTE_NOT_FOUND',
      });
    }
    if (dispute.status !== 'NEEDS_RESPONSE') {
      throw new ConflictException({
        statusCode: 409,
        error: `Dispute is in status ${dispute.status}, expected NEEDS_RESPONSE`,
        code: 'DISPUTE_NOT_RESPONDABLE',
      });
    }

    const adapter = this.processorFactory.getAdapter(dispute.pspProvider);
    const result = await adapter.submitDisputeEvidence(dispute.pspDisputeId, evidence);
    if (!result.success) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: result.errorMessage ?? 'PSP declined the evidence submission',
        code: 'EVIDENCE_SUBMISSION_FAILED',
      });
    }

    dispute.submitEvidence(evidence);
    await this.disputePort.save(dispute);
    this.logger.log(`Evidence submitted for dispute ${dispute.id}, now UNDER_REVIEW`);
    return dispute;
  }

  /**
   * Same transition as submitEvidence() above, but with CE3.0-shaped
   * structured evidence (see dispute-evidence.ts) instead of free text.
   * Serialized to a descriptive string for the actual PSP call —
   * `PSPAdapterPort.submitDisputeEvidence()`'s real-world shape (Stripe's
   * `evidence.enhanced_evidence`, a nested object with its own schema) is
   * more structured than this platform's current adapter integration
   * models; the structured fields are preserved locally (on
   * `Dispute.structuredEvidence`) for audit/CE3.0-eligibility checking
   * regardless of what the PSP call itself receives — same "mock keeps it
   * to a single field" simplification `submitDisputeEvidence()`'s own
   * adapter implementations already use.
   */
  async submitStructuredEvidence(disputeId: string, evidence: DisputeEvidence): Promise<Dispute> {
    const dispute = await this.disputePort.findById(disputeId);
    if (!dispute) {
      throw new NotFoundException({
        statusCode: 404,
        error: `Dispute ${disputeId} not found`,
        code: 'DISPUTE_NOT_FOUND',
      });
    }
    if (dispute.status !== 'NEEDS_RESPONSE') {
      throw new ConflictException({
        statusCode: 409,
        error: `Dispute is in status ${dispute.status}, expected NEEDS_RESPONSE`,
        code: 'DISPUTE_NOT_RESPONDABLE',
      });
    }

    const eligibility = evaluateCompellingEvidence3Eligibility(evidence, dispute.createdAt);
    const serialized =
      `Compelling Evidence 3.0 package — eligible=${eligibility.eligible}. ` +
      `Prior undisputed transactions: ${evidence.priorUndisputedPaymentIds.join(', ')}. ` +
      `Matched criteria: ${evidence.matchedCriteria.map((c) => `${c.type}=${c.value}`).join(', ')}.` +
      (evidence.freeText ? ` ${evidence.freeText}` : '');

    const adapter = this.processorFactory.getAdapter(dispute.pspProvider);
    const result = await adapter.submitDisputeEvidence(dispute.pspDisputeId, serialized);
    if (!result.success) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: result.errorMessage ?? 'PSP declined the evidence submission',
        code: 'EVIDENCE_SUBMISSION_FAILED',
      });
    }

    dispute.submitStructuredEvidence(evidence);
    await this.disputePort.save(dispute);
    this.logger.log(
      `Structured evidence submitted for dispute ${dispute.id} (CE3.0-eligible=${eligibility.eligible}), now UNDER_REVIEW`,
    );
    return dispute;
  }

  /**
   * The issuer declined the merchant's defense and opened pre-arbitration
   * — called from WebhookProcessingService on Adyen's `PREARBITRATION_OPEN`
   * event (there is no Stripe equivalent to call this from — see
   * `Dispute.openPreArbitration()`'s own docblock).
   */
  async openPreArbitrationByPspDisputeId(pspDisputeId: string): Promise<void> {
    const dispute = await this.disputePort.findByPspDisputeId(pspDisputeId);
    if (!dispute) {
      this.logger.warn(`Pre-arbitration webhook for unknown pspDisputeId=${pspDisputeId}`);
      return;
    }
    if (dispute.status !== 'UNDER_REVIEW') {
      // Redelivered webhook, or arrived after this dispute already moved
      // on some other way — same idempotency posture as resolveByPspDisputeId().
      this.logger.debug(
        `Pre-arbitration webhook for dispute ${dispute.id} already in status ${dispute.status}, ignoring`,
      );
      return;
    }
    dispute.openPreArbitration();

    // Auto-decide where confident enough, same "act immediately, before
    // this is ever visible to an operator" pattern recordDispute()'s
    // CONTEST branch already uses — MANUAL_REVIEW is the only outcome
    // that leaves this for a human.
    const category = categorizeDisputeReason(dispute.pspProvider as 'STRIPE' | 'ADYEN', dispute.reason);
    const autoAction = decidePreArbitrationAction(dispute.amount, category, this.autoAcceptThresholdMajorUnits);
    if (autoAction !== 'MANUAL_REVIEW') {
      try {
        const adapter = this.processorFactory.getAdapter(dispute.pspProvider);
        const result = await adapter.respondToPreArbitration(dispute.pspDisputeId, autoAction);
        if (result.success) {
          dispute.decidePreArbitration(autoAction);
        } else {
          this.logger.warn(
            `Auto pre-arbitration ${autoAction} declined by PSP for dispute ${dispute.id} (${result.errorMessage ?? 'no reason given'}) — leaving for manual review`,
          );
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Auto pre-arbitration ${autoAction} threw for dispute ${dispute.id}: ${msg} — leaving for manual review`,
        );
      }
    }

    await this.disputePort.save(dispute);
    this.eventEmitter.emit('dispute.pre_arbitration_opened', {
      disputeId: dispute.id,
      paymentId: dispute.paymentId,
      merchantId: dispute.merchantId,
      status: dispute.status,
      autoAction,
    });
    this.logger.warn(
      `Dispute ${dispute.id} entered pre-arbitration (category=${category}, auto-action=${autoAction}) — now ${dispute.status}`,
    );
  }

  /**
   * An operator's decision on an open pre-arbitration case — the only
   * genuinely operator-initiated action on this path besides submitEvidence()
   * (same reasoning this class's own docblock already gives for why that
   * one is special: everything else here reacts to what a PSP reported).
   * Also called internally by openPreArbitrationByPspDisputeId() above
   * when the auto-decision policy is confident enough to act without an
   * operator — same underlying PSP call either way.
   */
  async decidePreArbitration(disputeId: string, decision: 'ACCEPT' | 'DECLINE'): Promise<Dispute> {
    const dispute = await this.disputePort.findById(disputeId);
    if (!dispute) {
      throw new NotFoundException({
        statusCode: 404,
        error: `Dispute ${disputeId} not found`,
        code: 'DISPUTE_NOT_FOUND',
      });
    }
    if (dispute.status !== 'PRE_ARBITRATION') {
      throw new ConflictException({
        statusCode: 409,
        error: `Dispute is in status ${dispute.status}, expected PRE_ARBITRATION`,
        code: 'DISPUTE_NOT_IN_PRE_ARBITRATION',
      });
    }

    const adapter = this.processorFactory.getAdapter(dispute.pspProvider);
    const result = await adapter.respondToPreArbitration(dispute.pspDisputeId, decision);
    if (!result.success) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: result.errorMessage ?? 'PSP declined the pre-arbitration response',
        code: 'PRE_ARBITRATION_RESPONSE_FAILED',
      });
    }

    dispute.decidePreArbitration(decision);
    await this.disputePort.save(dispute);
    this.logger.log(`Pre-arbitration ${decision} for dispute ${dispute.id}, now ${dispute.status}`);
    return dispute;
  }

  /**
   * Adyen's own confirmation of a pre-arbitration decision
   * (`PREARBITRATION_ACCEPTED`/`PREARBITRATION_DECLINED`) — usually an
   * echo of this platform's own `decidePreArbitration()` call, but can
   * also be Adyen deciding on this platform's behalf when it wasn't
   * eligible to decide directly (see `Dispute.decidePreArbitration()`'s
   * own docblock). Idempotent: if the dispute already left PRE_ARBITRATION
   * (the normal case — this platform's own API call already applied the
   * decision before Adyen's webhook confirming it even arrives), this is
   * a no-op, same posture as `resolveByPspDisputeId()`'s own duplicate
   * handling.
   */
  async decidePreArbitrationByPspDisputeId(pspDisputeId: string, decision: 'ACCEPT' | 'DECLINE'): Promise<void> {
    const dispute = await this.disputePort.findByPspDisputeId(pspDisputeId);
    if (!dispute) {
      this.logger.warn(`Pre-arbitration decision webhook for unknown pspDisputeId=${pspDisputeId}`);
      return;
    }
    if (dispute.status !== 'PRE_ARBITRATION') {
      this.logger.debug(
        `Pre-arbitration decision webhook for dispute ${dispute.id} already in status ${dispute.status}, ignoring`,
      );
      return;
    }
    dispute.decidePreArbitration(decision);
    await this.disputePort.save(dispute);
    this.logger.log(`Pre-arbitration ${decision} (via webhook) for dispute ${dispute.id}, now ${dispute.status}`);
  }

  async findMany(filter?: FindDisputesFilter): Promise<Dispute[]> {
    return this.disputePort.findMany(filter);
  }

  async findById(id: string): Promise<Dispute | null> {
    return this.disputePort.findById(id);
  }

  /**
   * Applies the PSP's final decision — called from
   * WebhookProcessingService when a resolution webhook arrives (Stripe
   * `charge.dispute.closed`, Adyen `CHARGEBACK`/`CHARGEBACK_REVERSED`).
   */
  async resolveByPspDisputeId(pspDisputeId: string, outcome: 'WON' | 'LOST'): Promise<void> {
    const dispute = await this.disputePort.findByPspDisputeId(pspDisputeId);
    if (!dispute) {
      this.logger.warn(`Dispute resolution webhook for unknown pspDisputeId=${pspDisputeId}`);
      return;
    }
    if (dispute.status === 'WON' || dispute.status === 'LOST') {
      this.logger.debug(`Duplicate resolution webhook for dispute ${dispute.id}, already ${dispute.status}`);
      return;
    }

    // Forced onto master via findByIdOnMaster() instead of findById() — this gates
    // whether the payment/ledger side of a dispute resolution actually
    // runs. A stale (pre-DISPUTED) read here doesn't just show wrong data,
    // it makes this method silently skip the update below: a lost
    // dispute's charge.dispute.closed webhook, processed shortly after the
    // charge.dispute.created webhook that set DISPUTED, would race this
    // exact read. See PaymentRepositoryPort.findByIdOnMaster().
    const payment = await this.paymentRepository.findByIdOnMaster(dispute.paymentId);
    if (!payment || payment.status !== PaymentStatus.DISPUTED) {
      this.logger.warn(
        `Dispute ${dispute.id} resolved ${outcome} but payment ${dispute.paymentId} is not DISPUTED (status=${payment?.status ?? 'not found'}) — skipping payment/ledger update`,
      );
      dispute.resolve(outcome);
      await this.disputePort.save(dispute);
      this.emitResolvedEvent(dispute, outcome);
      return;
    }

    dispute.resolve(outcome);
    payment.resolveDispute(outcome);

    if (outcome === 'LOST') {
      // Same ledger shape as a normal refund (PaymentLifecycleService.refund())
      // — a lost chargeback moves money out of the merchant's account via
      // the PSP settlement account exactly like a refund does, it's just
      // not merchant-initiated. See PaymentAggregate.resolveDispute()'s
      // comment for why this reuses the refunds[] bookkeeping too. Same
      // settlement-currency replay as a normal refund, and for the same
      // reason — see PaymentLifecycleService.refund()'s comment.
      const settlementConversion = payment.settlementConversion;
      // Same proportional-reversal treatment a normal refund gets — see
      // PaymentLifecycleService.refund()'s comment and
      // createRefundEntries()'s splits param.
      const splits = payment.splits;
      const outboxEvent = LedgerOutboxEvent.createRefundEntries({
        id: uuidv4(),
        paymentId: payment.id,
        merchantId: payment.metadata.merchantId,
        refundAmount: dispute.amount,
        settlementConversion,
        splits,
        originalChargeAmount: splits ? payment.amount : undefined,
      });
      await this.dataSource.transaction(async (manager) => {
        await manager.save(PaymentMapper.toPersistence(payment));
        await this.ledgerOutbox.saveWithPayment(payment.id, outboxEvent, manager);
      });
    } else {
      await this.paymentRepository.update(payment);
    }

    await this.disputePort.save(dispute);

    const events = payment.pullDomainEvents();
    for (const event of events) {
      this.eventEmitter.emit(event.eventName, event);
    }
    this.emitResolvedEvent(dispute, outcome);

    this.logger.log(`Dispute ${dispute.id} resolved ${outcome} — payment ${payment.id} now ${payment.status}`);
  }

  private emitResolvedEvent(dispute: Dispute, outcome: 'WON' | 'LOST'): void {
    this.eventEmitter.emit('dispute.resolved', {
      disputeId: dispute.id,
      paymentId: dispute.paymentId,
      merchantId: dispute.merchantId,
      outcome,
      amount: dispute.amount.amount,
      currency: dispute.amount.currency.code,
      autoDecision: dispute.autoDecision,
    });
  }
}
