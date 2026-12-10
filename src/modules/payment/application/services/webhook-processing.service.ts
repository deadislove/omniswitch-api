import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PaymentRepositoryPort } from '../../ports/outbound/payment-repository.port';
import { SubscriptionPort } from '../../ports/outbound/subscription.port';
import { LedgerOutboxPort } from '../../ports/outbound/ledger-outbox.port';
import { LedgerOutboxEvent } from '../../domain/aggregates/ledger-outbox.aggregate';
import { PaymentAggregate, PSPProvider } from '../../domain/aggregates/payment.aggregate';
import { PaymentStatus } from '../../domain/value-objects/payment-status.vo';
import { AdyenNotificationRequestItem } from '../../adapters/psp/adyen/adyen-webhook.guard';
import { PaymentMapper } from '../../adapters/persistence/mappers/payment.mapper';
import { DisputeService } from './dispute.service';
import { ChargeLedgerParamsResolverService, toPaymentSplits } from './charge-ledger-params-resolver.service';
import { ReserveService } from './reserve.service';
import { buildCrossBorderTaxRecord } from '../../domain/services/tax-record';

/**
 * Webhook Processing Service
 * Normalizes Stripe/Adyen webhook payloads (already signature-verified by
 * StripeWebhookGuard/AdyenWebhookGuard) into PaymentAggregate transitions.
 *
 * PSPs redeliver webhooks at least once (on timeout, 5xx, etc.), so every
 * handler here must be idempotent — replays of an already-applied event are
 * logged and dropped rather than re-applied or thrown as errors.
 */
@Injectable()
export class WebhookProcessingService {
  private readonly logger = new Logger(WebhookProcessingService.name);

  constructor(
    private readonly paymentRepository: PaymentRepositoryPort,
    private readonly ledgerOutbox: LedgerOutboxPort,
    private readonly dataSource: DataSource,
    private readonly eventEmitter: EventEmitter2,
    private readonly disputeService: DisputeService,
    private readonly chargeLedgerParams: ChargeLedgerParamsResolverService,
    private readonly reserveService: ReserveService,
    private readonly subscriptionPort: SubscriptionPort,
  ) {}

  async handleStripeEvent(event: any): Promise<void> {
    const type = event?.type;
    const obj = event?.data?.object;
    if (!type || !obj?.id) {
      this.logger.warn('Stripe webhook missing type or data.object.id, ignoring');
      return;
    }

    switch (type) {
      case 'payment_intent.succeeded':
        await this.markSucceeded('STRIPE', obj.id, obj);
        break;
      case 'payment_intent.payment_failed':
        await this.markFailed(
          'STRIPE',
          obj.id,
          obj?.last_payment_error?.message ?? 'PSP reported payment failure',
          obj?.last_payment_error?.code,
        );
        break;
      case 'charge.dispute.created':
        // obj.id is the Dispute's own id (dp_xxx) — kept separately from the
        // PaymentIntent id (obj.payment_intent) so a later charge.dispute.closed
        // event (which only carries the dispute id rather than the PaymentIntent id)
        // can still find this dispute record.
        await this.markDisputed(
          'STRIPE',
          obj?.payment_intent ?? obj.id,
          obj.id,
          obj?.reason,
          obj?.enhanced_eligibility_types,
        );
        break;
      case 'charge.dispute.closed':
        // obj.status is 'won' | 'lost' | 'warning_closed' — only the first
        // two are a real resolution; 'warning_closed' means the dispute was
        // withdrawn before ever needing a merchant response.
        if (obj?.status === 'won' || obj?.status === 'lost') {
          await this.disputeService.resolveByPspDisputeId(obj.id, obj.status === 'won' ? 'WON' : 'LOST');
        }
        break;
      case 'payment_method.automatically_updated':
        // Visibility only — see the aggregate/roadmap decision this
        // implements: Stripe already keeps the same PaymentMethod id in
        // place when its automatic card-updater service refreshes a
        // card's expiry/number, so dunning's existing retry path (which
        // just replays subscription.paymentMethodId) already picks up the
        // update for free. This handler must never touch paymentMethodId
        // or any dunning state — doing so would be redundant at best and
        // would risk fighting Stripe's own update if it ever raced with a
        // concurrent retry.
        await this.handlePaymentMethodAutoUpdated(obj, event?.data?.previous_attributes);
        break;
      default:
        this.logger.debug(`Unhandled Stripe event type: ${type}`);
    }
  }

  async handleAdyenNotification(body: {
    notificationItems?: Array<{ NotificationRequestItem: AdyenNotificationRequestItem }>;
  }): Promise<void> {
    const items = body?.notificationItems ?? [];

    for (const wrapper of items) {
      const item = wrapper?.NotificationRequestItem;
      if (!item?.pspReference) continue;

      const success = item.success === 'true';

      switch (item.eventCode) {
        case 'AUTHORISATION':
          if (success) {
            await this.markSucceeded('ADYEN', item.pspReference, item);
          } else {
            await this.markFailed('ADYEN', item.pspReference, item.reason ?? 'Adyen authorisation refused');
          }
          break;
        case 'REFUND':
          this.logger.log(`Adyen REFUND notification for pspReference=${item.pspReference}, success=${success}`);
          break;
        case 'NOTIFICATION_OF_CHARGEBACK':
          // item.pspReference here is the chargeback's own reference — kept
          // as this dispute's pspDisputeId so a later CHARGEBACK/
          // CHARGEBACK_REVERSED notification can resolve it (see below).
          // item.originalReference points back to the original payment.
          await this.markDisputed('ADYEN', item.originalReference ?? item.pspReference, item.pspReference, item.reason);
          break;
        case 'PREARBITRATION_OPEN':
          // item.originalReference points back to NOTIFICATION_OF_CHARGEBACK's
          // own pspReference, i.e. this dispute's pspDisputeId — same
          // convention as CHARGEBACK/CHARGEBACK_REVERSED below.
          if (item.originalReference) {
            await this.disputeService.openPreArbitrationByPspDisputeId(item.originalReference);
          }
          break;
        case 'PREARBITRATION_ACCEPTED':
        case 'PREARBITRATION_DECLINED':
          if (item.originalReference) {
            await this.disputeService.decidePreArbitrationByPspDisputeId(
              item.originalReference,
              item.eventCode === 'PREARBITRATION_ACCEPTED' ? 'ACCEPT' : 'DECLINE',
            );
          }
          break;
        case 'CHARGEBACK':
        case 'CHARGEBACK_REVERSED':
        case 'SECOND_CHARGEBACK':
          // Simplification vs. real Adyen (whose originalReference chains
          // notification-to-notification rather than always back to the
          // first one): this mock assumes item.originalReference on all
          // three of these points at NOTIFICATION_OF_CHARGEBACK's own
          // pspReference, i.e. this dispute's pspDisputeId. CHARGEBACK is
          // the final, actual debit (LOST) on a dispute that never reached
          // pre-arbitration; SECOND_CHARGEBACK is the equivalent final-LOST
          // event when it did (issuer declined the defense, or the merchant/
          // Adyen accepted pre-arbitration — see Dispute.decidePreArbitration());
          // CHARGEBACK_REVERSED is the bank reversing it back to the
          // merchant (WON), whether or not pre-arbitration/arbitration was
          // involved. resolveByPspDisputeId() already tolerates being
          // called on a dispute sitting in PRE_ARBITRATION/ARBITRATION —
          // its only guard is "not already WON/LOST" — so no special
          // handling is needed here for which stage the dispute is at.
          if (item.originalReference) {
            await this.disputeService.resolveByPspDisputeId(
              item.originalReference,
              item.eventCode === 'CHARGEBACK_REVERSED' ? 'WON' : 'LOST',
            );
          }
          break;
        default:
          this.logger.debug(`Unhandled Adyen eventCode: ${item.eventCode}`);
      }
    }
  }

  private async markSucceeded(provider: PSPProvider, pspTransactionId: string, raw: unknown): Promise<void> {
    const payment = await this.paymentRepository.findByPspTransactionId(pspTransactionId);
    if (!payment) {
      this.logger.warn(`${provider} success webhook for unknown transaction ${pspTransactionId}`);
      return;
    }
    if (payment.status === PaymentStatus.SUCCEEDED) {
      this.logger.debug(`Duplicate ${provider} webhook: payment ${payment.id} already SUCCEEDED`);
      return;
    }
    if (payment.status !== PaymentStatus.PROCESSING && payment.status !== PaymentStatus.REQUIRES_ACTION) {
      this.logger.warn(
        `Ignoring ${provider} success webhook for payment ${payment.id} in unexpected status ${payment.status}`,
      );
      return;
    }

    if (payment.status === PaymentStatus.REQUIRES_ACTION) {
      payment.completeThreeDS({ authenticated: true });
    }
    payment.markSucceeded(pspTransactionId, raw as Record<string, unknown>);

    // This webhook is the first time funds are confirmed captured for a
    // payment that went through 3DS or an async/delayed PSP authorization —
    // book the ledger entry here, same as the saga's immediate-capture path
    // and PaymentLifecycleService.capture(). The earlier status checks above
    // (already-SUCCEEDED is a no-op) keep this from double-booking on a
    // redelivered webhook.
    // `payment.splits` — recorded on the payment intent before the PSP was
    // ever called (see PaymentCheckoutSaga.execute()'s docblock on why),
    // survives here regardless of the REQUIRES_ACTION detour this webhook
    // is resolving. Passed back into resolve() so it re-validates against
    // current merchant state (a connected account could in principle have
    // been deactivated between the original request and this webhook) and
    // is threaded through to the ledger entries below — without this, a
    // split charge that needed a 3DS challenge would silently lose its
    // split the moment the challenge completed.
    const { platformFee, settlementConversion, reserveHold, splits } = await this.chargeLedgerParams.resolve(
      payment.metadata.merchantId,
      payment.amount,
      payment.splits,
    );
    if (settlementConversion) {
      payment.recordSettlementConversion({
        currency: settlementConversion.convertedNetAmount.currency.code,
        rate: settlementConversion.rate,
        provider: settlementConversion.provider,
      });
      const taxRecord = buildCrossBorderTaxRecord(payment.amount, payment.binInfo);
      if (taxRecord) payment.recordTaxRecord(taxRecord);
    }
    // This `resolve()` call just re-derived FX rates fresh — possibly
    // different from whatever `payment.splits` already held from request
    // time (see PaymentAggregate.finalizeSplitConversions()'s docblock
    // for why: a 3DS challenge can take real time, and FX rates aren't
    // pinned across that gap). Overwrite with what's actually about to be
    // booked below, so a later refund replays the rate the money actually
    // moved at.
    if (splits && splits.length > 0) {
      payment.finalizeSplitConversions(toPaymentSplits(splits));
    }
    const outboxEvent = LedgerOutboxEvent.createChargeEntries({
      id: uuidv4(),
      paymentId: payment.id,
      merchantId: payment.metadata.merchantId,
      amount: payment.amount,
      platformFee,
      settlementConversion,
      reserveHold,
      splits,
      surcharge: payment.surchargeAmount,
    });

    await this.dataSource.transaction(async (manager) => {
      await manager.save(PaymentMapper.toPersistence(payment));
      await this.ledgerOutbox.saveWithPayment(payment.id, outboxEvent, manager);
      if (reserveHold) {
        await this.reserveService.recordHold(
          {
            paymentId: payment.id,
            merchantId: payment.metadata.merchantId,
            amount: reserveHold.amount,
            netAmount: reserveHold.netAmount,
            holdDays: reserveHold.holdDays,
          },
          manager,
        );
      }
    });

    this.publish(payment);
    this.logger.log(`Payment ${payment.id} confirmed SUCCEEDED via ${provider} webhook`);
  }

  private async markFailed(
    provider: PSPProvider,
    pspTransactionId: string,
    reason: string,
    errorCode?: string,
  ): Promise<void> {
    const payment = await this.paymentRepository.findByPspTransactionId(pspTransactionId);
    if (!payment) {
      this.logger.warn(`${provider} failure webhook for unknown transaction ${pspTransactionId}`);
      return;
    }
    if (payment.status === PaymentStatus.FAILED) {
      this.logger.debug(`Duplicate ${provider} webhook: payment ${payment.id} already FAILED`);
      return;
    }
    if (payment.status !== PaymentStatus.PROCESSING && payment.status !== PaymentStatus.REQUIRES_ACTION) {
      this.logger.warn(
        `Ignoring ${provider} failure webhook for payment ${payment.id} in unexpected status ${payment.status}`,
      );
      return;
    }

    payment.markFailed(reason, errorCode);
    await this.paymentRepository.update(payment);
    this.publish(payment);
    this.logger.log(`Payment ${payment.id} marked FAILED via ${provider} webhook: ${reason}`);
  }

  private async markDisputed(
    provider: PSPProvider,
    pspTransactionId: string,
    pspDisputeId: string,
    reason?: string,
    enhancedEligibilityTypes?: string[],
  ): Promise<void> {
    const payment = await this.paymentRepository.findByPspTransactionId(pspTransactionId);
    if (!payment) {
      this.logger.warn(`${provider} dispute webhook for unknown transaction ${pspTransactionId}`);
      return;
    }
    if (payment.status === PaymentStatus.DISPUTED) {
      this.logger.debug(`Duplicate ${provider} webhook: payment ${payment.id} already DISPUTED`);
      return;
    }
    // A chargeback on a payment that's already been partially refunded is a
    // normal real-world sequence (a partial refund for a shipping issue,
    // the cardholder disputes the rest anyway) — SUCCEEDED and
    // PARTIALLY_REFUNDED are both valid dispute origins. See
    // PaymentAggregate.resolveDispute() for how WON/LOST both account for
    // the refund history already present when the dispute started.
    if (payment.status !== PaymentStatus.SUCCEEDED && payment.status !== PaymentStatus.PARTIALLY_REFUNDED) {
      this.logger.warn(
        `Ignoring ${provider} dispute webhook for payment ${payment.id} in unexpected status ${payment.status}`,
      );
      return;
    }

    // remainingRefundable rather than the full payment.amount — economically,
    // what's actually still at risk in this dispute is whatever hasn't
    // already been refunded. This also matters for consistency: a LOST
    // resolution books a ledger refund entry for this exact amount
    // (DisputeService.resolveByPspDisputeId()) and
    // PaymentAggregate.resolveDispute() adds the same amount to the
    // payment's own refund history — using the full original amount here
    // for a payment that's already been partially refunded would double-
    // count the portion already refunded in both places.
    const disputedAmount = payment.remainingRefundable;
    payment.markDisputed(reason);
    await this.paymentRepository.update(payment);
    await this.disputeService.recordDispute({
      paymentId: payment.id,
      merchantId: payment.metadata.merchantId,
      pspProvider: provider,
      pspDisputeId,
      amount: disputedAmount,
      reason,
      enhancedEligibilityTypes,
    });
    this.publish(payment);
    this.logger.warn(`Payment ${payment.id} marked DISPUTED via ${provider} webhook`);
  }

  /**
   * One `payment_method.auto_updated` event per subscription currently
   * billing off this payment method — more than one subscription can
   * legitimately share the same stored card. `fingerprintChanged` (via
   * Stripe's own `previous_attributes.card.fingerprint`, only present
   * when the card number itself changed, beyond just its expiry) feeds the
   * "same card" gap documented on fraud-signal-scoring.ts, rather than
   * being invented here.
   */
  private async handlePaymentMethodAutoUpdated(
    obj: { id?: string; customer?: string; card?: { last4?: string; exp_month?: number; exp_year?: number } },
    previousAttributes: { card?: { fingerprint?: string } } | undefined,
  ): Promise<void> {
    const paymentMethodId = obj?.id;
    if (!paymentMethodId) {
      this.logger.warn('Stripe payment_method.automatically_updated webhook missing payment method id, ignoring');
      return;
    }

    const payload = {
      paymentMethodId,
      customerId: obj.customer,
      last4: obj.card?.last4,
      expMonth: obj.card?.exp_month,
      expYear: obj.card?.exp_year,
      fingerprintChanged: !!previousAttributes?.card?.fingerprint,
    };

    const subscriptions = await this.subscriptionPort.findByPaymentMethodId(paymentMethodId);
    if (subscriptions.length === 0) {
      this.logger.log(`Stripe Account Updater refreshed payment method ${paymentMethodId} (no matching subscription)`);
      this.eventEmitter.emit('payment_method.auto_updated', payload);
      return;
    }

    for (const subscription of subscriptions) {
      this.eventEmitter.emit('payment_method.auto_updated', {
        ...payload,
        subscriptionId: subscription.id,
        merchantId: subscription.merchantId,
      });
    }
    this.logger.log(
      `Stripe Account Updater refreshed payment method ${paymentMethodId}, affecting ${subscriptions.length} subscription(s)`,
    );
  }

  private publish(payment: PaymentAggregate): void {
    const events = payment.pullDomainEvents();
    for (const event of events) {
      this.eventEmitter.emit(event.eventName, event);
    }
  }
}
