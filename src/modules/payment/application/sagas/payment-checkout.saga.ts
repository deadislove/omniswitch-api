import { Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { PaymentRepositoryPort } from '../../ports/outbound/payment-repository.port';
import { LedgerOutboxPort } from '../../ports/outbound/ledger-outbox.port';
import { AcquirerRoutingService } from '../services/acquirer-routing.service';
import {
  PaymentAggregate,
  PSPProvider,
  PaymentInitiator,
  PspRiskSignal,
} from '../../domain/aggregates/payment.aggregate';
import { LedgerOutboxEvent } from '../../domain/aggregates/ledger-outbox.aggregate';
import { Money } from '../../domain/value-objects/money.vo';
import { BinInfo } from '../../domain/value-objects/bin-info.vo';
import { PaymentStatus } from '../../domain/value-objects/payment-status.vo';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PaymentMapper } from '../../adapters/persistence/mappers/payment.mapper';
import { PaymentEntity } from '../../adapters/persistence/entities/payment.entity';
import {
  ChargeLedgerParamsResolverService,
  ChargeLedgerParams,
  toPaymentSplits,
} from '../services/charge-ledger-params-resolver.service';
import { ReserveService } from '../services/reserve.service';
import { buildCrossBorderTaxRecord } from '../../domain/services/tax-record';
import { evaluateInterchangeQualification } from '../../domain/services/interchange-qualification';
import { evaluateScaExemption } from '../../domain/services/sca-exemption';
import { ScaExemptionTrackerService } from '../services/sca-exemption-tracker.service';
import { AmbiguousRiskMonitoringService } from '../services/ambiguous-risk-monitoring.service';
import { FraudSignalResolverService } from '../services/fraud-signal-resolver.service';
import { AmlReviewMonitoringService } from '../services/aml-review-monitoring.service';
import { isAmbiguousOutcomeError } from '../../adapters/psp/payment-processor.factory';
import { traced } from '../../../../shared/utils/traced';
import { validateSurcharge } from '../../domain/services/surcharge';
import { SurchargeConfigService } from '../services/surcharge-config.service';

export interface CheckoutSagaInput {
  paymentId: string;
  idempotencyKey: string;
  amount: Money;
  merchantId: string;
  customerId?: string;
  orderId?: string;
  description?: string;
  statementDescriptor?: string;
  /**
   * Arbitrary merchant-supplied key-value pairs — `ChargePaymentDto.metadata`
   * was documented and validated but never actually threaded past the
   * controller until now, despite `PaymentMetadata.metadata` and
   * `PSPChargeRequest.metadata` both already existing to receive it.
   * Stored on `PaymentAggregate.metadata` and forwarded to the PSP request
   * (Stripe/Adyen both have a real `metadata` concept on their own charge
   * objects — see each adapter's `charge()`), beyond just persisted locally.
   */
  metadata?: Record<string, string>;
  binInfo?: BinInfo;
  paymentMethodId?: string;
  cardToken?: string;
  preferredProvider?: PSPProvider;
  captureMethod?: 'automatic' | 'manual';
  /** Marketplace split targets — see ChargeLedgerParamsResolverService.resolve()'s docblock. */
  splits?: { merchantId: string; amount: Money }[];
  /** Real, indexed PaymentEntity columns — see PaymentEntity.delegationId's docblock. Currently only populated by PaymentController.charge()/ChargeApprovalService.approve() for an agent-initiated charge. See DelegationService/delegation.aggregate.ts. */
  delegationId?: string;
  initiatedBy?: PaymentInitiator;
  /**
   * This charge's amount as a percentage (0-100) of the delegation's
   * remaining monthly budget *before* this charge — see
   * PaymentAggregate.calculateRiskScore()'s docblock. Computed two ways
   * depending on which path a charge takes: `PaymentController.charge()`'s
   * immediate-execution AGENT branch derives it from the freshly-loaded,
   * pre-reservation `Delegation` already in memory;
   * `ChargeApprovalService.approve()` re-derives it from the delegation's
   * *current* state at approval time (see
   * `ChargeApprovalService.deriveAgentPercentOfRemainingMonthlyBudget()`'s
   * own docblock for the full reasoning, including why "current state" is
   * actually more relevant here than a frozen creation-time snapshot
   * would be) — until this was fixed, `approve()` left this permanently
   * `undefined`, which mattered more than a typical missing signal would:
   * `ChargeApproval` only ever exists for a charge above
   * `requireApprovalAboveAmount`, so by construction every charge on this
   * path is one of the delegation's *largest*. Can still legitimately be
   * `undefined` on the `approve()` path in a couple of edge cases (the
   * calendar month rolled over between creation and approval, or the
   * numbers don't leave room for a meaningful percentage) — see that
   * method's own docblock.
   */
  agentPercentOfRemainingMonthlyBudget?: number;
  /**
   * True for a subscription charge where the cardholder genuinely isn't
   * present for this specific attempt (a renewal or a plan-change
   * proration, both initiated by `SubscriptionService` against an
   * already-established payment method) — the real MIT (merchant-
   * initiated transaction) exemption category `evaluateScaExemption()`
   * checks first, ahead of the amount/risk-based ones. `SubscriptionService`
   * only ever sets this `true` for its renewal/proration call sites —
   * a subscription's first-period charge stays unset, since that one
   * genuinely is the cardholder-present moment (or, for a trial
   * conversion, stands in for
   * the `PSPAdapterPort.verifyPaymentMethod()` authentication that
   * already happened at trial signup), the same real-world distinction
   * PSD2 draws.
   */
  isMitRenewal?: boolean;
  /** Opaque ID a checkout page's fingerprinting script computed — see `DeviceFingerprintPort`'s own docblock. Never raw signal data. */
  deviceFingerprintId?: string;
  /** Extracted server-side from the live request (`req.ip`) by `PaymentController.charge()` — never merchant-supplied. `undefined` on `ChargeApprovalService.approve()`'s deferred-replay path, which has no live request to extract an IP from. */
  clientIp?: string;
  /** Optional raw signal metadata the checkout script may also send, forwarded to `DeviceFingerprintPort.resolve()` for the self-hosted adapter's own consistency checks — see that adapter's own docblock. */
  deviceSignalMetadata?: Record<string, unknown>;
  /** See `ChargePaymentDto.surchargeAmount`'s own docblock. Requires `captureMethod` "automatic" — `PaymentController.charge()` rejects the manual + surcharge combination before this saga ever runs. */
  surchargeAmount?: Money;
  /** See `ChargePaymentDto.surchargeDisclosureAcknowledged`'s own docblock. */
  surchargeDisclosureAcknowledged?: boolean;
}

export interface CheckoutSagaResult {
  paymentId: string;
  status: PaymentStatus;
  pspTransactionId?: string;
  pspProvider?: PSPProvider;
  actionUrl?: string;
  riskScore?: number;
  requiresAction: boolean;
  usedFallback: boolean;
  estimatedFee?: Money;
  surchargeAmount?: Money;
  /** Only set when status is FAILED or AMBIGUOUS — the PSP's own decline code, if it returned one (a routing failure that never reached a PSP has none), or PSP_TIMEOUT_AMBIGUOUS/PSP_ALL_FAILED for the saga's own aggregate codes. See SubscriptionService's decline-code-aware dunning for the one caller that reads this. */
  errorCode?: string;
}

/**
 * Payment Checkout Saga
 * Orchestrates the multi-step checkout flow with compensating transactions.
 *
 * Steps:
 * 1. Create Payment Intent (PENDING, no ledger entry yet)
 * 2. Risk Assessment (scored and stored for audit; does not gate anything)
 * 3. Smart PSP Routing
 * 4. PSP Charge — the PSP's own response is the only thing that can produce
 *    a REQUIRES_ACTION result
 * 5. Update Payment Status + Publish Domain Events; write the ledger outbox
 *    entry only once the charge is actually confirmed (SUCCEEDED)
 *
 * 3DS: Step 4 used to be skipped entirely whenever Step 2's risk score
 * crossed a threshold — instead of calling the PSP, the saga fabricated a
 * `https://3ds.omniswitch.io/challenge/...` URL and put the payment straight
 * into REQUIRES_ACTION. That URL resolved to nothing, and — worse — the PSP
 * was never actually called, so there was no `pspTransactionId`. A payment
 * that entered REQUIRES_ACTION this way could never be resolved by any
 * webhook; it was stuck permanently. The PSP is now always called, and its
 * own response decides REQUIRES_ACTION vs. SUCCEEDED — matching how Stripe
 * and Adyen actually work (the PSP's real-time SCA/3DS2 engine makes this
 * call rather than the merchant, pre-emptively, before ever attempting the charge).
 * `binCountry` is still forwarded as a hint (PSD2 requires a challenge for
 * European cards), but it informs the PSP's decision, it doesn't replace it.
 *
 * Ledger timing: entries used to be written in Step 1, atomically with the
 * payment intent, *before* the PSP was ever called. That double-booked
 * settlement funds that were never actually charged (a routing/PSP failure
 * still left a PAYMENT_CHARGED entry on the books), and — once manual
 * capture was added — produced two PAYMENT_CHARGED entries for a single
 * payment: capturing a REQUIRES_CAPTURE payment produced duplicate ledger
 * rows for the same paymentId. Entries are now written only at the moment
 * funds are actually confirmed captured: the SUCCEEDED branch here (immediate capture), or
 * PaymentLifecycleService.capture() (manual capture), or
 * WebhookProcessingService (PSP-confirmed via webhook).
 *
 * Compensating Transactions on failure:
 * - If every PSP attempt resolves to an explicit decline: mark payment
 *   FAILED with errorCode PSP_ALL_FAILED, and rethrow so the request fails.
 * - If the outcome is still ambiguous after PaymentProcessorFactory's
 *   built-in same-provider retry (see isAmbiguousOutcomeError): mark
 *   payment AMBIGUOUS with errorCode PSP_TIMEOUT_AMBIGUOUS and return
 *   normally instead of throwing. Throwing here would make
 *   IdempotencyInterceptor delete its Redis lock/cache (it does that on
 *   any thrown error), so a client's legitimate retry with the same
 *   Idempotency-Key header would generate a brand-new paymentId and
 *   re-run the whole saga — producing a second, real charge attempt on
 *   top of a first attempt that might have already succeeded at the PSP.
 *   Returning normally instead means the retry hits the interceptor's
 *   cached AMBIGUOUS response, exactly as intended.
 * - If DB write fails: no charge attempted (safe)
 * - If charge succeeds but DB update fails: idempotency key prevents double charge
 */
@Injectable()
export class PaymentCheckoutSaga {
  private readonly logger = new Logger(PaymentCheckoutSaga.name);

  constructor(
    private readonly paymentRepository: PaymentRepositoryPort,
    private readonly ledgerOutbox: LedgerOutboxPort,
    private readonly acquirerRouting: AcquirerRoutingService,
    private readonly dataSource: DataSource,
    private readonly eventEmitter: EventEmitter2,
    private readonly chargeLedgerParams: ChargeLedgerParamsResolverService,
    private readonly reserveService: ReserveService,
    private readonly ambiguousRiskMonitoring: AmbiguousRiskMonitoringService,
    private readonly amlReviewMonitoring: AmlReviewMonitoringService,
    private readonly scaExemptionTracker: ScaExemptionTrackerService,
    private readonly fraudSignalResolver: FraudSignalResolverService,
    private readonly surchargeConfig: SurchargeConfigService,
  ) {}

  async execute(input: CheckoutSagaInput): Promise<CheckoutSagaResult> {
    this.logger.log(`[Saga] Starting checkout for payment ${input.paymentId}`);

    // Computed *before* this payment is ever saved (Step 1 below) —
    // querying after would always find this exact payment's own
    // just-written row and wrongly report "not first" on every single
    // charge, including the genuinely first one. See
    // PaymentAggregate.calculateRiskScore()'s docblock.
    let isFirstChargeToMerchant: boolean | undefined;
    if (input.delegationId) {
      const hasChargedBefore = await this.paymentRepository.existsForDelegationAndMerchant(
        input.delegationId,
        input.merchantId,
      );
      isFirstChargeToMerchant = !hasChargedBefore;
    }

    // ─── Step 1: Create Payment Intent ───────────────────────────────────────
    // No ledger entry yet — see class docblock. Funds haven't moved.
    const payment = PaymentAggregate.create({
      id: input.paymentId,
      amount: input.amount,
      idempotencyKey: input.idempotencyKey,
      metadata: {
        merchantId: input.merchantId,
        customerId: input.customerId,
        orderId: input.orderId,
        description: input.description,
        statementDescriptor: input.statementDescriptor,
        metadata: input.metadata,
      },
      binInfo: input.binInfo,
      delegationId: input.delegationId,
      initiatedBy: input.initiatedBy,
      surchargeAmount: input.surchargeAmount,
      surchargeDisclosureAcknowledged: input.surchargeDisclosureAcknowledged,
    });

    await this.paymentRepository.save(payment);

    this.logger.log(`[Saga] Step 1 complete: Payment intent created ${input.paymentId}`);

    // Resolve fee/reserve/settlement/split parameters now, before the PSP is
    // ever called — not in Step 5 where this used to happen. Every other
    // failure mode this method resolves for (bad FX lookup) already
    // tolerated being discovered late by falling back silently; an invalid
    // `splits` request (unknown/non-connected recipient, total exceeding
    // the net payout) is the first case that can *throw* here, and doing
    // that after a real PSP charge already succeeded would leave a
    // customer actually charged with no way to recover — the saga has no
    // compensating "undo the charge" step for that. Resolving up front
    // means an invalid split fails the request before money moves, same as
    // a routing failure below.
    let chargeLedgerParams: ChargeLedgerParams;
    try {
      chargeLedgerParams = await this.chargeLedgerParams.resolve(input.merchantId, input.amount, input.splits);
    } catch (paramsError: unknown) {
      const msg = paramsError instanceof Error ? paramsError.message : String(paramsError);
      this.logger.error(`[Saga] Charge ledger params invalid: ${msg}`);
      await this.compensate_markFailed(payment, msg, 'INVALID_CHARGE_PARAMS');
      throw paramsError;
    }

    // Surcharge validated here too — before the PSP is ever called, same
    // "fail before money moves" posture as the invalid-splits check above.
    // `getEffectiveCapBps` is deliberately resolved from
    // `chargeLedgerParams.enabledPspProviders`, independent of whichever
    // PSP `AcquirerRoutingService` eventually picks in Step 3 below — the
    // surcharge is disclosed to the cardholder before this platform's
    // internal PSP choice is even made, so the cap it's checked against
    // can't depend on that choice. See `SurchargeConfigService.getEffectiveCapBps()`'s
    // own docblock for why the conservative (minimum) cap across every
    // entitled PSP is the only cap that's safe to use this early.
    if (input.surchargeAmount && !input.surchargeAmount.isZero()) {
      const validation = validateSurcharge({
        baseAmount: input.amount,
        surchargeAmount: input.surchargeAmount,
        disclosureAcknowledged: input.surchargeDisclosureAcknowledged === true,
        region: input.binInfo?.country,
        capBps: this.surchargeConfig.getEffectiveCapBps(chargeLedgerParams.enabledPspProviders),
        bannedRegions: this.surchargeConfig.getBannedRegions(),
      });
      if (!validation.allowed) {
        const msg = `Surcharge rejected: ${validation.rejectionCode} (requested ${input.surchargeAmount.toString()}, cap ${validation.capAmount.toString()})`;
        this.logger.error(`[Saga] ${msg}`);
        await this.compensate_markFailed(payment, msg, `SURCHARGE_${validation.rejectionCode}`);
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: msg,
          code: `SURCHARGE_${validation.rejectionCode}`,
        });
      }
    }

    // Recorded on the payment intent now, regardless of how this charge
    // resolves — not only in the SUCCEEDED branch below. A charge that
    // comes back REQUIRES_ACTION (3DS) doesn't book ledger entries here at
    // all; WebhookProcessingService.markSucceeded() does, once the
    // customer completes the challenge, and by then the only thing it has
    // to work with is the persisted Payment row — it has no access to this
    // request's original `splits`. Recording them on the payment now (they
    // survive the `paymentRepository.update()` call in the REQUIRES_ACTION
    // branch below) means that webhook-driven confirmation can still find
    // and honor them; leaving this for only the SUCCEEDED branch would
    // silently drop a split for any charge that happens to need a 3DS
    // challenge. (REQUIRES_CAPTURE can't occur here — see this method's
    // `splits` are guarded to `captureMethod: "automatic"` at the
    // controller, and REQUIRES_CAPTURE is only ever returned for
    // "manual".)
    if (chargeLedgerParams.splits && chargeLedgerParams.splits.length > 0) {
      // Recorded here (before the PSP is ever called) so a split survives
      // a 3DS detour (see this block's own comment above). Each split's
      // settlementConversion at this point is provisional — a 3DS-deferred
      // confirmation re-resolves fresh FX rates for actual booking (see
      // WebhookProcessingService.markSucceeded()), and
      // PaymentAggregate.finalizeSplitConversions() (called from whichever
      // path actually books this charge, below and in that service)
      // overwrites it with whatever rate was actually used — so a later
      // refund always replays the rate the money actually moved at,
      // rather than this request-time guess.
      payment.recordSplits(toPaymentSplits(chargeLedgerParams.splits));
    }

    // ─── Step 2: Risk Assessment ─────────────────────────────────────────────
    // Scored and stored for audit/telemetry, but deliberately does not
    // decide anything here — see the class docblock's 3DS note below. The
    // PSP's own charge response (Step 4) is the only thing that can put a
    // payment into REQUIRES_ACTION.
    // agentContext is only computed for an agent-initiated charge — see
    // PaymentAggregate.calculateRiskScore()'s docblock for why a human
    // charge's scoring is entirely unaffected by these two signals.
    // (isFirstChargeToMerchant was computed above, before Step 1's save.)
    // Resolved for every charge (human or agent) — unlike agentContext
    // above, velocity/device signals aren't delegation-specific. See
    // FraudSignalResolverService's own docblock for why this is safe to
    // resolve before the PSP is ever called.
    const fraudSignals = await this.fraudSignalResolver.resolve({
      merchantId: input.merchantId,
      deviceFingerprintId: input.deviceFingerprintId,
      clientIp: input.clientIp,
      deviceSignalMetadata: input.deviceSignalMetadata,
    });
    const riskScore = payment.calculateRiskScore(
      input.delegationId
        ? {
            isFirstChargeToMerchant,
            percentOfRemainingMonthlyBudget: input.agentPercentOfRemainingMonthlyBudget,
          }
        : undefined,
      fraudSignals,
    );

    this.logger.log(`[Saga] Step 2: Risk score=${riskScore}`);

    // ─── SCA exemption (only computed when it could plausibly apply) ────────
    // MIT doesn't depend on card origin at all; LOW_VALUE/TRANSACTION_RISK_ANALYSIS
    // are specifically PSD2/EEA concepts — see evaluateScaExemption()'s own
    // docblock. Skipped entirely otherwise, same "only present when the
    // needed signal exists" posture as taxRecord/interchangeQualification —
    // the overwhelming majority of charges have no reason to carry this.
    const isMitRenewal = input.isMitRenewal === true;
    const isEuropean = input.binInfo?.isEuropean() ?? false;
    let scaExemptionRequested: ReturnType<typeof evaluateScaExemption>['exemption'];
    if (isMitRenewal || isEuropean) {
      const lowValueStreakCount =
        !isMitRenewal && input.paymentMethodId ? await this.scaExemptionTracker.getStreak(input.paymentMethodId) : 0;
      const eligibility = evaluateScaExemption({
        amount: input.amount,
        riskScore,
        isMitRenewal,
        isEuropean,
        lowValueStreakCount,
      });
      scaExemptionRequested = eligibility.exemption;
      payment.recordScaExemptionRequested(eligibility.exemption, eligibility.reason);
    }

    // The actual amount debited from the cardholder's card — base amount
    // plus surcharge, if any. Routing's own cost estimate and the PSP
    // charge call both need this total, not `input.amount` alone;
    // everything else (platformFee, reserve, splits, risk scoring above)
    // stays keyed on `input.amount` — see `SurchargeConfigService`'s own
    // docblock for why surcharge is deliberately independent of those.
    const totalChargeAmount = input.surchargeAmount ? input.amount.add(input.surchargeAmount) : input.amount;

    // ─── Step 3: Smart PSP Routing ───────────────────────────────────────────
    let routingDecision: any;
    try {
      const routing = await traced(
        'saga.route',
        () =>
          this.acquirerRouting.selectOptimalAdapter({
            amount: totalChargeAmount,
            binInfo: input.binInfo,
            merchantId: input.merchantId,
            preferredProvider: input.preferredProvider,
            entitledProviders: chargeLedgerParams.enabledPspProviders,
          }),
        { 'payment.id': input.paymentId },
      );
      routingDecision = routing.decision;
    } catch (routingError: unknown) {
      const msg = routingError instanceof Error ? routingError.message : String(routingError);
      this.logger.error(`[Saga] Routing failed: ${msg}`);
      await this.compensate_markFailed(payment, `No available PSP: ${msg}`);
      throw routingError;
    }

    // ─── Step 4: PSP Charge ──────────────────────────────────────────────────
    payment.startProcessing(routingDecision.selectedProvider);
    await this.paymentRepository.update(payment);

    // Execute charge with fallback
    let chargeResult: any;
    let usedFallback = false;
    let finalProvider = routingDecision.selectedProvider;

    try {
      const {
        result,
        provider,
        usedFallback: fb,
      } = await traced(
        'saga.charge',
        () =>
          this.acquirerRouting.executeWithSmartRouting(
            {
              amount: totalChargeAmount,
              binInfo: input.binInfo,
              merchantId: input.merchantId,
              preferredProvider: input.preferredProvider,
              entitledProviders: chargeLedgerParams.enabledPspProviders,
            },
            (adapter) =>
              adapter.charge({
                paymentId: input.paymentId,
                idempotencyKey: input.idempotencyKey,
                amount: totalChargeAmount,
                currency: input.amount.currency.code,
                merchantId: input.merchantId,
                customerId: input.customerId,
                description: input.description,
                statementDescriptor: input.statementDescriptor,
                metadata: input.metadata,
                paymentMethodId: input.paymentMethodId,
                cardToken: input.cardToken,
                captureMethod: input.captureMethod,
                binCountry: input.binInfo?.country,
                scaExemptionRequested,
              }),
          ),
        { 'payment.id': input.paymentId, 'payment.amount': totalChargeAmount.toString() },
      );

      chargeResult = result;
      usedFallback = fb;
      finalProvider = provider;
    } catch (chargeError: unknown) {
      const msg = chargeError instanceof Error ? chargeError.message : String(chargeError);
      if (isAmbiguousOutcomeError(chargeError)) {
        this.logger.error(`[Saga] PSP outcome ambiguous, could not be resolved: ${msg}`);
        await this.compensate_markAmbiguous(payment, msg);
        return {
          paymentId: input.paymentId,
          status: PaymentStatus.AMBIGUOUS,
          pspProvider: finalProvider,
          riskScore,
          requiresAction: false,
          usedFallback,
          errorCode: 'PSP_TIMEOUT_AMBIGUOUS',
        };
      }
      this.logger.error(`[Saga] All PSP providers failed: ${msg}`);
      await this.compensate_markFailed(payment, msg, 'PSP_ALL_FAILED');
      throw chargeError;
    }

    // ─── Step 5: Update Payment Status ──────────────────────────────────────
    if (chargeResult.status === 'SUCCEEDED') {
      payment.markSucceeded(
        chargeResult.transactionId,
        chargeResult.rawResponse,
        chargeResult.riskSignal,
        chargeResult.avsResult,
        chargeResult.cvvResult,
        chargeResult.scaExemptionIndicator,
        chargeResult.networkTokenized,
        chargeResult.paymentMethodType,
      );
      // A LOW_VALUE exemption that actually went through without a
      // challenge advances this payment method's streak toward the real
      // PSD2 cap; anything else that reached SUCCEEDED (a real
      // authentication happened, or no exemption was relevant at all)
      // resets it — see ScaExemptionTrackerService's own docblock.
      if (input.paymentMethodId) {
        if (chargeResult.scaExemptionIndicator === 'LOW_VALUE') {
          await this.scaExemptionTracker.recordLowValueExemptionUsed(input.paymentMethodId);
        } else if (scaExemptionRequested === 'LOW_VALUE') {
          await this.scaExemptionTracker.resetStreak(input.paymentMethodId);
        }
      }

      // Authorization and capture happen in this same PSP call
      // (automatic capture — the default) — settlementDelayHours is
      // always 0 here. See PaymentLifecycleService.capture() for the
      // manual-capture branch, where a real delay can accrue.
      if (input.binInfo) {
        payment.recordInterchangeQualification(
          evaluateInterchangeQualification({
            cardBrand: input.binInfo.cardBrand,
            cardProduct: input.binInfo.cardProduct,
            avsResult: chargeResult.avsResult,
            cvvResult: chargeResult.cvvResult,
            settlementDelayHours: 0,
          }),
        );
      }

      // Funds are confirmed captured *now* — this is the only place in the
      // immediate-capture path where a ledger entry should be written.
      // (chargeLedgerParams was already resolved before the PSP was called
      // above — reused here rather than re-resolved, so this can't diverge
      // from what was validated pre-charge.)
      const { platformFee, settlementConversion, reserveHold, splits } = chargeLedgerParams;
      if (settlementConversion) {
        // So a later refund/lost-dispute can replay this exact rate — see
        // PaymentAggregate.recordSettlementConversion()'s docblock.
        payment.recordSettlementConversion({
          currency: settlementConversion.convertedNetAmount.currency.code,
          rate: settlementConversion.rate,
          provider: settlementConversion.provider,
        });
        const taxRecord = buildCrossBorderTaxRecord(input.amount, input.binInfo);
        if (taxRecord) payment.recordTaxRecord(taxRecord);
      }
      // (splits were already recorded on `payment` right after
      // chargeLedgerParams resolved, above — recordSplits() is a no-op on
      // a second call. This immediate-capture path reuses that same
      // resolve() result for booking, so finalizeSplitConversions() below
      // is a same-data overwrite here — the call site that actually
      // matters is WebhookProcessingService.markSucceeded()'s re-resolved
      // splits, see PaymentAggregate.finalizeSplitConversions()'s
      // docblock. Called unconditionally anyway so `payment.splits`'s FX
      // portion always reflects whatever resolve() call actually fed
      // createChargeEntries() — never an assumption about which path ran.)
      if (splits && splits.length > 0) {
        payment.finalizeSplitConversions(toPaymentSplits(splits));
      }
      const outboxEvent = LedgerOutboxEvent.createChargeEntries({
        id: uuidv4(),
        paymentId: input.paymentId,
        merchantId: input.merchantId,
        amount: input.amount,
        platformFee,
        settlementConversion,
        reserveHold,
        splits,
        surcharge: payment.surchargeAmount,
      });

      await this.dataSource.transaction(async (manager) => {
        await manager.save(this.toPaymentEntity(payment));
        await this.ledgerOutbox.saveWithPayment(input.paymentId, outboxEvent, manager);
        if (reserveHold) {
          await this.reserveService.recordHold(
            {
              paymentId: input.paymentId,
              merchantId: input.merchantId,
              amount: reserveHold.amount,
              netAmount: reserveHold.netAmount,
              holdDays: reserveHold.holdDays,
            },
            manager,
          );
        }
      });

      this.publishDomainEvents(payment);

      this.logger.log(`[Saga] Payment ${input.paymentId} succeeded via ${finalProvider}`);

      return {
        paymentId: input.paymentId,
        status: PaymentStatus.SUCCEEDED,
        pspTransactionId: chargeResult.transactionId,
        pspProvider: finalProvider,
        riskScore,
        requiresAction: false,
        usedFallback,
        estimatedFee: routingDecision.estimatedFee,
        surchargeAmount: input.surchargeAmount,
      };
    }

    if (chargeResult.status === 'REQUIRES_CAPTURE') {
      payment.requiresCapture(
        chargeResult.transactionId,
        chargeResult.rawResponse,
        chargeResult.riskSignal,
        chargeResult.avsResult,
        chargeResult.cvvResult,
        chargeResult.scaExemptionIndicator,
        chargeResult.networkTokenized,
        chargeResult.paymentMethodType,
      );
      if (input.paymentMethodId) {
        if (chargeResult.scaExemptionIndicator === 'LOW_VALUE') {
          await this.scaExemptionTracker.recordLowValueExemptionUsed(input.paymentMethodId);
        } else if (scaExemptionRequested === 'LOW_VALUE') {
          await this.scaExemptionTracker.resetStreak(input.paymentMethodId);
        }
      }
      await this.paymentRepository.update(payment);
      this.publishDomainEvents(payment);

      this.logger.log(`[Saga] Payment ${input.paymentId} authorized via ${finalProvider}, awaiting capture`);

      return {
        paymentId: input.paymentId,
        status: PaymentStatus.REQUIRES_CAPTURE,
        pspTransactionId: chargeResult.transactionId,
        pspProvider: finalProvider,
        riskScore,
        requiresAction: false,
        usedFallback,
        estimatedFee: routingDecision.estimatedFee,
      };
    }

    if (chargeResult.status === 'REQUIRES_ACTION') {
      payment.requiresAction(chargeResult.actionUrl!, riskScore, chargeResult.transactionId);
      // A real challenge is happening now — whatever was requested
      // (including a LOW_VALUE claim the PSP's own SCA engine rejected),
      // this is a genuine fresh authentication, so the streak resets.
      if (input.paymentMethodId && scaExemptionRequested === 'LOW_VALUE') {
        await this.scaExemptionTracker.resetStreak(input.paymentMethodId);
      }
      await this.paymentRepository.update(payment);
      this.publishDomainEvents(payment);

      return {
        paymentId: input.paymentId,
        status: PaymentStatus.REQUIRES_ACTION,
        pspTransactionId: chargeResult.transactionId,
        pspProvider: finalProvider,
        actionUrl: chargeResult.actionUrl,
        riskScore,
        requiresAction: true,
        usedFallback,
        estimatedFee: routingDecision.estimatedFee,
        surchargeAmount: input.surchargeAmount,
      };
    }

    // PSP returned FAILED. finalProvider instead of payment.pspProvider — the
    // latter is only ever set by startProcessing() at the *first*
    // attempt, and would be stale here if a fallback attempt (a
    // different provider) is what actually produced this decline.
    await this.compensate_markFailed(
      payment,
      chargeResult.errorMessage || 'PSP declined',
      chargeResult.errorCode,
      finalProvider,
      chargeResult.riskSignal,
    );

    return {
      paymentId: input.paymentId,
      status: PaymentStatus.FAILED,
      pspProvider: finalProvider,
      riskScore,
      requiresAction: false,
      usedFallback,
      errorCode: chargeResult.errorCode,
    };
  }

  // ─── Compensating Transaction ─────────────────────────────────────────────

  /**
   * Compensating transaction: Mark payment as failed and persist.
   * Called when any step in the saga fails.
   */
  private async compensate_markFailed(
    payment: PaymentAggregate,
    reason: string,
    errorCode?: string,
    pspProvider?: PSPProvider,
    pspRiskSignal?: PspRiskSignal,
  ): Promise<void> {
    try {
      payment.markFailed(reason, errorCode, pspProvider, pspRiskSignal);
      await this.paymentRepository.update(payment);
      this.publishDomainEvents(payment);
      this.logger.warn(`[Saga] Compensating transaction: Payment ${payment.id} marked FAILED: ${reason}`);
      // Best-effort, deliberately outside the try above's own scope of
      // concern — same reasoning as compensate_markAmbiguous()'s own
      // separate catch around ambiguousRiskMonitoring.evaluate() below: an
      // AML-review evaluation failure must never mask the real
      // compensation outcome above.
      try {
        await this.amlReviewMonitoring.evaluate(payment.metadata.merchantId, errorCode, pspProvider);
      } catch (monitoringError: unknown) {
        const msg = monitoringError instanceof Error ? monitoringError.message : String(monitoringError);
        this.logger.error(
          `[Saga] AML-review evaluation failed for merchant ${payment.metadata.merchantId} (payment ${payment.id} still correctly marked FAILED): ${msg}`,
        );
      }
    } catch (compensationError: unknown) {
      const msg = compensationError instanceof Error ? compensationError.message : String(compensationError);
      this.logger.error(`[Saga] CRITICAL: Compensation failed for payment ${payment.id}: ${msg}`);
      // In production: alert on-call, write to dead-letter queue
    }
  }

  private async compensate_markAmbiguous(payment: PaymentAggregate, reason: string): Promise<void> {
    try {
      payment.markAmbiguous(reason, 'PSP_TIMEOUT_AMBIGUOUS');
      await this.paymentRepository.update(payment);
      this.publishDomainEvents(payment);
      this.logger.warn(`[Saga] Compensating transaction: Payment ${payment.id} marked AMBIGUOUS: ${reason}`);
      // Best-effort, deliberately outside the try above's own scope of
      // concern — a risk-flagging failure must never mask the real
      // compensation outcome above, so it gets its own catch rather than
      // falling into the same one and logging a misleading "compensation
      // failed" for something that actually succeeded.
      try {
        await this.ambiguousRiskMonitoring.evaluate(payment.metadata.merchantId);
      } catch (monitoringError: unknown) {
        const msg = monitoringError instanceof Error ? monitoringError.message : String(monitoringError);
        this.logger.error(
          `[Saga] Ambiguous-risk evaluation failed for merchant ${payment.metadata.merchantId} (payment ${payment.id} still correctly marked AMBIGUOUS): ${msg}`,
        );
      }
    } catch (compensationError: unknown) {
      const msg = compensationError instanceof Error ? compensationError.message : String(compensationError);
      this.logger.error(`[Saga] CRITICAL: Compensation failed for payment ${payment.id}: ${msg}`);
      // In production: alert on-call, write to dead-letter queue
    }
  }

  private publishDomainEvents(payment: PaymentAggregate): void {
    const events = payment.pullDomainEvents();
    for (const event of events) {
      this.eventEmitter.emit(event.eventName, event);
    }
  }

  private toPaymentEntity(payment: PaymentAggregate): PaymentEntity {
    return PaymentMapper.toPersistence(payment);
  }
}
