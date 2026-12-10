import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';

// Entities
import { PaymentEntity } from './adapters/persistence/entities/payment.entity';
import { LedgerOutboxEntity } from './adapters/persistence/entities/ledger-outbox.entity';
import { ReconciliationRunEntity } from './adapters/persistence/entities/reconciliation-run.entity';
import { DisputeEntity } from './adapters/persistence/entities/dispute.entity';
import { ReserveHoldEntity } from './adapters/persistence/entities/reserve-hold.entity';
import { SubscriptionEntity } from './adapters/persistence/entities/subscription.entity';
import { PlanEntity } from './adapters/persistence/entities/plan.entity';
import { PayoutEntity } from './adapters/persistence/entities/payout.entity';
import { BnplOrderEntity } from './adapters/persistence/entities/bnpl-order.entity';
import { BnplOrderTypeOrmRepository } from './adapters/persistence/repositories/bnpl-order-typeorm.repository';
import { BnplOrderPort } from './ports/outbound/bnpl-order.port';
import { BnplAdapterPort } from './ports/outbound/bnpl-adapter.port';
import { KlarnaBnplAdapter } from './adapters/bnpl/klarna-bnpl.adapter';
import { BnplService } from './application/services/bnpl.service';
import { BnplController } from './application/controllers/bnpl.controller';
import { MerchantStatementEntity } from './adapters/persistence/entities/merchant-statement.entity';
import { MerchantStatementTypeOrmRepository } from './adapters/persistence/repositories/merchant-statement-typeorm.repository';
import { MerchantStatementPort } from './ports/outbound/merchant-statement.port';
import { MerchantStatementService } from './application/services/merchant-statement.service';
import { MerchantStatementController } from './application/controllers/merchant-statement.controller';
import { MerchantStatementAdminController } from './application/controllers/merchant-statement-admin.controller';
import { MerchantTaxForm1099KEntity } from './adapters/persistence/entities/merchant-tax-form-1099k.entity';
import { MerchantTaxForm1099KTypeOrmRepository } from './adapters/persistence/repositories/merchant-tax-form-1099k-typeorm.repository';
import { MerchantTaxFormPort } from './ports/outbound/merchant-tax-form.port';
import { TaxForm1099KService } from './application/services/tax-form-1099k.service';
import { MerchantTaxForm1099KController } from './application/controllers/merchant-tax-form-1099k.controller';
import { MerchantTaxForm1099KAdminController } from './application/controllers/merchant-tax-form-1099k-admin.controller';
import { PspOperationalConfigEntity } from './adapters/persistence/entities/psp-operational-config.entity';
import { PspOperationalConfigTypeOrmRepository } from './adapters/persistence/repositories/psp-operational-config-typeorm.repository';
import { PspOperationalConfigPort } from './ports/outbound/psp-operational-config.port';
import { PspOperationalConfigService } from './application/services/psp-operational-config.service';
import { PspOperationalConfigAdminController } from './application/controllers/psp-operational-config-admin.controller';
import { PayoutSweepRunEntity } from './adapters/persistence/entities/payout-sweep-run.entity';
import { DelegationEntity } from './adapters/persistence/entities/delegation.entity';
import { ChargeApprovalEntity } from './adapters/persistence/entities/charge-approval.entity';

// Repositories
import {
  PaymentTypeOrmRepository,
  LedgerOutboxTypeOrmRepository,
} from './adapters/persistence/repositories/payment-typeorm.repository';
import { ReconciliationTypeOrmRepository } from './adapters/persistence/repositories/reconciliation-typeorm.repository';
import { DisputeTypeOrmRepository } from './adapters/persistence/repositories/dispute-typeorm.repository';
import { ReserveHoldTypeOrmRepository } from './adapters/persistence/repositories/reserve-hold-typeorm.repository';
import { SubscriptionTypeOrmRepository } from './adapters/persistence/repositories/subscription-typeorm.repository';
import { PlanTypeOrmRepository } from './adapters/persistence/repositories/plan-typeorm.repository';
import { PayoutTypeOrmRepository } from './adapters/persistence/repositories/payout-typeorm.repository';
import { MockBankTransferAdapter } from './adapters/bank/mock-bank-transfer.adapter';
import { AchBankTransferAdapter } from './adapters/bank/ach-bank-transfer.adapter';
import { WireBankTransferAdapter } from './adapters/bank/wire-bank-transfer.adapter';
import { InstantBankTransferAdapter } from './adapters/bank/instant-bank-transfer.adapter';
import { BankTransferWebhookGuard } from './adapters/bank/bank-transfer-webhook.guard';
import { DelegationTypeOrmRepository } from './adapters/persistence/repositories/delegation-typeorm.repository';
import { ChargeApprovalTypeOrmRepository } from './adapters/persistence/repositories/charge-approval-typeorm.repository';

// Ports
import { PaymentRepositoryPort } from './ports/outbound/payment-repository.port';
import { LedgerOutboxPort } from './ports/outbound/ledger-outbox.port';
import { CachePort } from './ports/outbound/cache.port';
import { DeviceFingerprintPort } from './ports/outbound/device-fingerprint.port';
import { ReconciliationPort } from './ports/outbound/reconciliation.port';
import { DisputePort } from './ports/outbound/dispute.port';
import { FXRateProviderPort } from './ports/outbound/fx-rate-provider.port';
import { ReserveHoldPort } from './ports/outbound/reserve-hold.port';
import { SubscriptionPort } from './ports/outbound/subscription.port';
import { PlanPort } from './ports/outbound/plan.port';
import { PayoutPort } from './ports/outbound/payout.port';
import { BankTransferPort } from './ports/outbound/bank-transfer.port';
import { DelegationPort } from './ports/outbound/delegation.port';
import { ChargeApprovalPort } from './ports/outbound/charge-approval.port';

// Adapters
import { RedisCacheAdapter } from './adapters/cache/redis-cache.adapter';
import { MockDeviceFingerprintAdapter } from './adapters/fraud-signals/mock-device-fingerprint.adapter';
import { SelfHostedDeviceFingerprintAdapter } from './adapters/fraud-signals/self-hosted-device-fingerprint.adapter';
import { StripePSPAdapter } from './adapters/psp/stripe/stripe-psp.adapter';
import { AdyenPSPAdapter } from './adapters/psp/adyen/adyen-psp.adapter';
import { PaymentProcessorFactory } from './adapters/psp/payment-processor.factory';
import { RedisCircuitBreakerService } from './adapters/circuit-breaker/redis-circuit-breaker.service';
import { MerchantPspExposureService } from './adapters/circuit-breaker/merchant-psp-exposure.service';
import { FXRateProviderAdapter } from './adapters/fx/fx-rate-provider.adapter';

// Application Services
import { AcquirerRoutingService } from './application/services/acquirer-routing.service';
import { PaymentCheckoutSaga } from './application/sagas/payment-checkout.saga';
import { FraudSignalResolverService } from './application/services/fraud-signal-resolver.service';
import { IdempotencyInterceptor } from './application/interceptors/idempotency.interceptor';
import { WebhookProcessingService } from './application/services/webhook-processing.service';
import { PaymentLifecycleService } from './application/services/payment-lifecycle.service';
import { LedgerOutboxRelayService } from './application/services/ledger-outbox-relay.service';
import { OutboxRecoveryService } from './application/services/outbox-recovery.service';
import { ReconciliationService } from './application/services/reconciliation.service';
import { DisputeService } from './application/services/dispute.service';
import { ChargeLedgerParamsResolverService } from './application/services/charge-ledger-params-resolver.service';
import { ReserveService } from './application/services/reserve.service';
import { SubscriptionService } from './application/services/subscription.service';
import { RiskTieringService } from './application/services/risk-tiering.service';
import { PlanService } from './application/services/plan.service';
import { PayoutService } from './application/services/payout.service';
import { DelegationService } from './application/services/delegation.service';
import { ChargeApprovalService } from './application/services/charge-approval.service';
import { LegalHoldService } from './application/services/legal-hold.service';
import { AmbiguousPaymentService } from './application/services/ambiguous-payment.service';
import { AmbiguousRiskMonitoringService } from './application/services/ambiguous-risk-monitoring.service';
import { AmlReviewMonitoringService } from './application/services/aml-review-monitoring.service';
import { AmlReviewNotificationDispatcherService } from './application/services/aml-review-notification-dispatcher.service';
import { EmailAmlReviewNotificationAdapter } from './adapters/notifications/email-aml-review-notification.adapter';
import { SlackAmlReviewNotificationAdapter } from './adapters/notifications/slack-aml-review-notification.adapter';
import { WebhookAmlReviewNotificationAdapter } from './adapters/notifications/webhook-aml-review-notification.adapter';
import { ChargebackMonitoringService } from './application/services/chargeback-monitoring.service';
import { ScaExemptionTrackerService } from './application/services/sca-exemption-tracker.service';
import { ChargebackMonitoringNotificationDispatcherService } from './application/services/chargeback-monitoring-notification-dispatcher.service';
import { EmailChargebackMonitoringNotificationAdapter } from './adapters/notifications/email-chargeback-monitoring-notification.adapter';
import { SlackChargebackMonitoringNotificationAdapter } from './adapters/notifications/slack-chargeback-monitoring-notification.adapter';
import { WebhookChargebackMonitoringNotificationAdapter } from './adapters/notifications/webhook-chargeback-monitoring-notification.adapter';
import { PspFeeScheduleService } from './application/services/psp-fee-schedule.service';
import { SurchargeConfigService } from './application/services/surcharge-config.service';
import { PspCostReconciliationService } from './application/services/psp-cost-reconciliation.service';
import { ReservePolicyEscalationListener } from './application/services/reserve-policy-escalation.listener';
import { DisputeNotificationDispatcherService } from './application/services/dispute-notification-dispatcher.service';
import { DisputeNotificationListener } from './application/services/dispute-notification.listener';
import { EmailDisputeNotificationAdapter } from './adapters/notifications/email-dispute-notification.adapter';
import { SlackDisputeNotificationAdapter } from './adapters/notifications/slack-dispute-notification.adapter';
import { WebhookDisputeNotificationAdapter } from './adapters/notifications/webhook-dispute-notification.adapter';
import { SubscriptionNotificationDispatcherService } from './application/services/subscription-notification-dispatcher.service';
import { SubscriptionNotificationListener } from './application/services/subscription-notification.listener';
import { EmailSubscriptionNotificationAdapter } from './adapters/notifications/email-subscription-notification.adapter';
import { SlackSubscriptionNotificationAdapter } from './adapters/notifications/slack-subscription-notification.adapter';
import { WebhookSubscriptionNotificationAdapter } from './adapters/notifications/webhook-subscription-notification.adapter';

// Controller
import { PaymentController } from './application/controllers/payment.controller';
import { WebhookController } from './application/controllers/webhook.controller';
import { OutboxAdminController } from './application/controllers/outbox-admin.controller';
import { ReconciliationAdminController } from './application/controllers/reconciliation-admin.controller';
import { DisputeAdminController } from './application/controllers/dispute-admin.controller';
import { ReserveAdminController } from './application/controllers/reserve-admin.controller';
import { SubscriptionController } from './application/controllers/subscription.controller';
import { SubscriptionAdminController } from './application/controllers/subscription-admin.controller';
import { RiskTieringAdminController } from './application/controllers/risk-tiering-admin.controller';
import { PlanController } from './application/controllers/plan.controller';
import { MarketplacePayoutAdminController } from './application/controllers/marketplace-payout-admin.controller';
import { DelegationController } from './application/controllers/delegation.controller';
import { ChargeApprovalController } from './application/controllers/charge-approval.controller';
import { LegalHoldAdminController } from './application/controllers/legal-hold-admin.controller';
import { AmbiguousPaymentAdminController } from './application/controllers/ambiguous-payment-admin.controller';
import { AmbiguousRiskAdminController } from './application/controllers/ambiguous-risk-admin.controller';
import { AmlReviewAdminController } from './application/controllers/aml-review-admin.controller';
import { ChargebackMonitoringAdminController } from './application/controllers/chargeback-monitoring-admin.controller';
import { PspCostReconciliationAdminController } from './application/controllers/psp-cost-reconciliation-admin.controller';

// Webhook Guards
import { StripeWebhookGuard } from './adapters/psp/stripe/stripe-webhook.guard';
import { AdyenWebhookGuard } from './adapters/psp/adyen/adyen-webhook.guard';

// Shared
import { AuthModule } from '../../shared/auth/auth.module';
import { JwtAuthGuard } from '../../shared/guards/jwt-auth.guard';
import { RolesGuard } from '../../shared/guards/roles.guard';
import { HmacSignatureGuard } from '../../shared/guards/hmac-signature.guard';
import { MerchantThrottlerGuard } from '../../shared/guards/merchant-throttler.guard';
import { DegradedPspAwareThrottlerGuard } from '../../shared/guards/degraded-psp-aware-throttler.guard';

// Merchant (per-merchant HMAC secret lookup)
import { MerchantModule } from '../merchant/merchant.module';
import { VaultModule } from '../../shared/vault/vault.module';
import { WebhookDeliveryLogModule } from '../../shared/webhook-delivery-log/webhook-delivery-log.module';
import { WebhookDeliveryReplayService } from './application/services/webhook-delivery-replay.service';
import { WebhookDeliveryAdminController } from './application/controllers/webhook-delivery-admin.controller';

@Module({
  imports: [
    ConfigModule,
    AuthModule,
    MerchantModule,
    VaultModule,
    WebhookDeliveryLogModule,
    TypeOrmModule.forFeature([
      PaymentEntity,
      LedgerOutboxEntity,
      ReconciliationRunEntity,
      DisputeEntity,
      ReserveHoldEntity,
      SubscriptionEntity,
      PlanEntity,
      PayoutEntity,
      PayoutSweepRunEntity,
      DelegationEntity,
      ChargeApprovalEntity,
      BnplOrderEntity,
      MerchantStatementEntity,
      MerchantTaxForm1099KEntity,
      PspOperationalConfigEntity,
    ]),
    // No separate ThrottlerModule registration here: @nestjs/throttler's
    // ThrottlerModule is @Global(), so there is exactly one
    // ThrottlerStorageService/THROTTLER_OPTIONS for the whole app regardless
    // of how many modules call forRoot/forRootAsync — a second registration
    // doesn't get MerchantThrottlerGuard its own counters, it just resolves
    // to the same global one — a supposedly-independent "burst limit=5"
    // registration here would be silently ignored in favor of AppModule's
    // limit=10. MerchantThrottlerGuard reuses the same
    // 'default'/'burst' tiers as the global IP-keyed guard; they stay
    // independent per-merchant vs per-IP anyway because ThrottlerGuard's
    // generateKey() hashes the tracker value into the storage key.
    //
    // No EventEmitterModule.forRoot() here either, and this one is NOT the
    // same "silently resolves to the global one" story as Throttler above —
    // @nestjs/event-emitter's forRoot() does `useValue: new EventEmitter2(...)`
    // on *every* call, so a second forRoot() (this module used to have one)
    // doesn't harmlessly collapse into app.module.ts's — it creates a
    // genuinely separate EventEmitter2 instance, silently splitting the
    // app's event bus in two: a listener via `app.get(EventEmitter2)`
    // (resolving to AppModule's instance) would never receive events
    // DisputeService emits (resolving to this module's instance) — 0
    // received, rather than a timing flake. AppModule's registration already
    // covers the whole app via @Global(); a second one here would be pure
    // duplication that's actively harmful, beyond just redundant.
  ],
  controllers: [
    PaymentController,
    WebhookController,
    OutboxAdminController,
    ReconciliationAdminController,
    DisputeAdminController,
    ReserveAdminController,
    SubscriptionController,
    SubscriptionAdminController,
    RiskTieringAdminController,
    PlanController,
    MarketplacePayoutAdminController,
    DelegationController,
    ChargeApprovalController,
    LegalHoldAdminController,
    AmbiguousPaymentAdminController,
    AmbiguousRiskAdminController,
    AmlReviewAdminController,
    ChargebackMonitoringAdminController,
    PspOperationalConfigAdminController,
    PspCostReconciliationAdminController,
    WebhookDeliveryAdminController,
    BnplController,
    MerchantStatementController,
    MerchantStatementAdminController,
    MerchantTaxForm1099KController,
    MerchantTaxForm1099KAdminController,
  ],
  providers: [
    // PSP Adapters
    StripePSPAdapter,
    AdyenPSPAdapter,
    PaymentProcessorFactory,
    RedisCircuitBreakerService,
    MerchantPspExposureService,

    // Cache Adapter
    RedisCacheAdapter,

    // Port bindings (abstract -> concrete)
    {
      provide: PaymentRepositoryPort,
      useClass: PaymentTypeOrmRepository,
    },
    {
      provide: LedgerOutboxPort,
      useClass: LedgerOutboxTypeOrmRepository,
    },
    {
      provide: CachePort,
      useClass: RedisCacheAdapter,
    },
    {
      provide: ReconciliationPort,
      useClass: ReconciliationTypeOrmRepository,
    },
    {
      provide: DisputePort,
      useClass: DisputeTypeOrmRepository,
    },
    {
      provide: FXRateProviderPort,
      useClass: FXRateProviderAdapter,
    },
    {
      provide: ReserveHoldPort,
      useClass: ReserveHoldTypeOrmRepository,
    },
    {
      provide: SubscriptionPort,
      useClass: SubscriptionTypeOrmRepository,
    },
    {
      provide: PlanPort,
      useClass: PlanTypeOrmRepository,
    },
    {
      provide: PayoutPort,
      useClass: PayoutTypeOrmRepository,
    },
    {
      provide: BnplOrderPort,
      useClass: BnplOrderTypeOrmRepository,
    },
    {
      provide: BnplAdapterPort,
      useClass: KlarnaBnplAdapter,
    },
    BnplService,
    {
      provide: MerchantStatementPort,
      useClass: MerchantStatementTypeOrmRepository,
    },
    MerchantStatementService,
    {
      provide: MerchantTaxFormPort,
      useClass: MerchantTaxForm1099KTypeOrmRepository,
    },
    TaxForm1099KService,
    {
      provide: PspOperationalConfigPort,
      useClass: PspOperationalConfigTypeOrmRepository,
    },
    PspOperationalConfigService,
    // Real adapters as ordinary providers (each has its own ConfigService
    // dependency), then a useFactory picks which one BankTransferPort
    // actually resolves to at DI-container build time — BANK_TRANSFER_PROVIDER
    // ('mock' (default) / 'ach' / 'wire'). Every existing caller of
    // BankTransferPort (PayoutService) is unaffected by which one wins.
    MockBankTransferAdapter,
    AchBankTransferAdapter,
    WireBankTransferAdapter,
    // Also an ordinary provider, but deliberately never one of the
    // useFactory's choices below — PayoutService injects this one
    // directly, since picking the instant rail is a per-payout/
    // per-merchant decision, rather than a whole-deployment default. See
    // BankTransferPort's own docblock.
    InstantBankTransferAdapter,
    {
      provide: BankTransferPort,
      useFactory: (
        mock: MockBankTransferAdapter,
        ach: AchBankTransferAdapter,
        wire: WireBankTransferAdapter,
        config: ConfigService,
      ) => {
        const provider = config.get<string>('BANK_TRANSFER_PROVIDER', 'mock');
        switch (provider) {
          case 'mock':
            return mock;
          case 'ach':
            return ach;
          case 'wire':
            return wire;
          default:
            throw new Error(`Unknown BANK_TRANSFER_PROVIDER: "${provider}" (expected mock/ach/wire)`);
        }
      },
      inject: [MockBankTransferAdapter, AchBankTransferAdapter, WireBankTransferAdapter, ConfigService],
    },
    {
      provide: DelegationPort,
      useClass: DelegationTypeOrmRepository,
    },
    {
      provide: ChargeApprovalPort,
      useClass: ChargeApprovalTypeOrmRepository,
    },

    // Application Services
    AcquirerRoutingService,
    PaymentCheckoutSaga,
    IdempotencyInterceptor,
    WebhookProcessingService,
    PaymentLifecycleService,
    LedgerOutboxRelayService,
    OutboxRecoveryService,
    ReconciliationService,
    DisputeService,
    ChargeLedgerParamsResolverService,
    ReserveService,
    SubscriptionService,
    RiskTieringService,
    PlanService,
    PayoutService,
    DelegationService,
    ChargeApprovalService,
    LegalHoldService,
    AmbiguousPaymentService,
    AmbiguousRiskMonitoringService,
    PspFeeScheduleService,
    SurchargeConfigService,
    PspCostReconciliationService,
    ReservePolicyEscalationListener,

    // Dispute notification channel adapters + the @OnEvent listener that
    // actually subscribes dispute.created/dispute.resolved to something,
    // for the first time (see DisputeNotificationListener's docblock).
    EmailDisputeNotificationAdapter,
    SlackDisputeNotificationAdapter,
    WebhookDisputeNotificationAdapter,
    DisputeNotificationDispatcherService,
    DisputeNotificationListener,

    // Subscription notification channel adapters + the @OnEvent listener
    // that actually subscribes subscription.past_due/subscription.canceled
    // to something, for the first time (see SubscriptionNotificationListener's
    // docblock) — a separate channel/target pair per merchant from disputes.
    EmailSubscriptionNotificationAdapter,
    SlackSubscriptionNotificationAdapter,
    WebhookSubscriptionNotificationAdapter,
    SubscriptionNotificationDispatcherService,
    SubscriptionNotificationListener,

    // AML-review notification channel adapters + dispatcher — called
    // directly by AmlReviewMonitoringService, instead of via an @OnEvent
    // listener (see AmlReviewNotificationDispatcherService's docblock
    // for why this event family doesn't need one).
    EmailAmlReviewNotificationAdapter,
    SlackAmlReviewNotificationAdapter,
    WebhookAmlReviewNotificationAdapter,
    AmlReviewNotificationDispatcherService,
    AmlReviewMonitoringService,

    // Chargeback-monitoring-program (VDMP/ECP) notification channel
    // adapters + dispatcher — same "called directly, no @OnEvent
    // listener needed" reasoning as the AML-review block above.
    EmailChargebackMonitoringNotificationAdapter,
    SlackChargebackMonitoringNotificationAdapter,
    WebhookChargebackMonitoringNotificationAdapter,
    ChargebackMonitoringNotificationDispatcherService,
    ChargebackMonitoringService,

    // SCA exemption streak tracking (Redis-backed via CachePort, already
    // bound above) — PaymentCheckoutSaga's own dependency.
    ScaExemptionTrackerService,

    // Real adapters as ordinary providers (each has its own ConfigService
    // dependency), then a useFactory picks which one DeviceFingerprintPort
    // actually resolves to at DI-container build time —
    // DEVICE_FINGERPRINT_PROVIDER ('mock' (default) / 'self-hosted'). Same
    // idiom as KYCProviderPort/KYC_PROVIDER. No third, vendor-backed option
    // here by design — see DeviceFingerprintPort's own docblock for why.
    MockDeviceFingerprintAdapter,
    SelfHostedDeviceFingerprintAdapter,
    {
      provide: DeviceFingerprintPort,
      useFactory: (
        mock: MockDeviceFingerprintAdapter,
        selfHosted: SelfHostedDeviceFingerprintAdapter,
        config: ConfigService,
      ) => {
        const provider = config.get<string>('DEVICE_FINGERPRINT_PROVIDER', 'mock');
        switch (provider) {
          case 'mock':
            return mock;
          case 'self-hosted':
            return selfHosted;
          default:
            throw new Error(`Unknown DEVICE_FINGERPRINT_PROVIDER: "${provider}" (expected mock/self-hosted)`);
        }
      },
      inject: [MockDeviceFingerprintAdapter, SelfHostedDeviceFingerprintAdapter, ConfigService],
    },
    // Velocity counting (Redis-backed via CachePort, already bound above)
    // + the device-fingerprint signal above — PaymentCheckoutSaga's own
    // dependency, same "resolve everything before the PSP is called, in
    // one service" shape as ChargeLedgerParamsResolverService.
    FraudSignalResolverService,

    // Webhook delivery log — read/replay side (the write side is called
    // directly from inside each Webhook*NotificationAdapter above,
    // itself injecting WebhookDeliveryLogModule's exported service).
    WebhookDeliveryReplayService,

    // Auth
    JwtAuthGuard,
    RolesGuard,
    HmacSignatureGuard,
    MerchantThrottlerGuard,
    DegradedPspAwareThrottlerGuard,

    // Webhook signature guards
    StripeWebhookGuard,
    AdyenWebhookGuard,
    BankTransferWebhookGuard,
  ],
  exports: [
    PaymentRepositoryPort,
    AcquirerRoutingService,
    PaymentProcessorFactory,
    CachePort,
    LedgerOutboxPort,
    ReconciliationPort,
  ],
})
export class PaymentModule {}
