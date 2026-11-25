import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * Merchant Entity
 * Credential + configuration record for a tenant of the gateway. Backs both
 * login (API Key ID + Secret -> JWT) and per-merchant HMAC signing keys.
 */
@Entity('merchants')
@Index(['apiKeyId'], { unique: true })
@Index(['merchantId'], { unique: true })
export class MerchantEntity {
  @PrimaryColumn('uuid')
  id: string;

  /** Business-facing id used everywhere else in the app (JWT's `merchantId` claim, ledger accountId, etc.) */
  @Column({ name: 'merchant_id' })
  merchantId: string;

  @Column()
  name: string;

  @Column({ name: 'api_key_id' })
  apiKeyId: string;

  /** bcrypt hash — the plaintext secret is only ever shown once, at creation/rotation time. */
  @Column({ name: 'api_key_secret_hash' })
  apiKeySecretHash: string;

  /**
   * Per-merchant HMAC signing key for HmacSignatureGuard, envelope-encrypted
   * via Vault's Transit engine (VaultTransitService) — this column holds
   * ciphertext, never plaintext. See docs/technical/secret-management.md.
   */
  @Column({ name: 'hmac_secret_ciphertext' })
  hmacSecretCiphertext: string;

  @Column({ type: 'jsonb' })
  roles: string[];

  @Column({ name: 'is_active', default: true })
  isActive: boolean;

  /**
   * Platform fee rate, in basis points (150 = 1.5%). Applied by
   * PaymentCheckoutSaga/PaymentLifecycleService.capture() to every charge
   * and capture booked to this merchant's ledger entries. Defaults to 150
   * (the rate that used to be hardcoded everywhere) so existing merchants
   * see no behavior change. Deliberately basis points rather than a float
   * percentage/decimal — avoids the rounding ambiguity of "is 1.5 already a
   * fraction or a percent" at every call site that reads it.
   */
  @Column({ name: 'platform_fee_bps', type: 'int', default: 150 })
  platformFeeBps: number;

  /**
   * Optional volume-based fee schedule — supersedes platformFeeBps for a
   * charge once this merchant's trailing-current-calendar-month SUCCEEDED
   * charge volume (in the *same currency* as the charge being priced —
   * see ChargeLedgerParamsResolverService.resolve()'s docblock for why
   * this doesn't attempt to blend currencies into one figure) reaches a
   * tier's threshold. Sorted ascending by minVolumeMinorUnits; the
   * highest tier whose threshold the trailing volume has reached applies,
   * and volume below the lowest configured tier still falls back to
   * platformFeeBps — so a merchant doesn't need a redundant "0" tier just
   * to keep their existing flat rate below the first real volume break.
   * Null (the default) means "no tiers" — every existing merchant's
   * behavior is completely unchanged unless this is explicitly set via
   * PATCH /admin/merchants/:id/fee-tiers.
   */
  @Column({ name: 'fee_tiers', type: 'jsonb', nullable: true })
  feeTiers?: { minVolumeMinorUnits: string; bps: number }[] | null;

  /**
   * TOTP secret, envelope-encrypted via Vault Transit — same posture as
   * hmacSecretCiphertext (never plaintext at rest). Set as soon as
   * enrollment starts (POST /auth/mfa/enroll), but `mfaEnabled` stays
   * false until the merchant proves they actually captured it correctly
   * (POST /auth/mfa/confirm) — an unconfirmed secret enforces nothing.
   */
  // Explicit type: 'varchar' — TypeORM infers a column's SQL type from
  // TypeScript's emitted design:type reflection metadata, which collapses
  // any union type (string | null) to bare Object; without this it fails
  // at DataSource.initialize() with `Data type "Object" ... is not
  // supported` — that failure shows up at runtime rather than compile time, so it's easy to miss.
  @Column({ name: 'mfa_secret_ciphertext', type: 'varchar', nullable: true })
  mfaSecretCiphertext?: string | null;

  @Column({ name: 'mfa_enabled', default: false })
  mfaEnabled: boolean;

  /**
   * bcrypt hashes of unused single-use recovery codes (never plaintext at
   * rest, same reasoning as apiKeySecretHash) — consumed one at a time by
   * MfaService.verifyCode() as a fallback when the authenticator device
   * isn't available. Regenerated (old ones invalidated) every time MFA is
   * re-confirmed.
   */
  @Column({ name: 'mfa_backup_code_hashes', type: 'jsonb', default: '[]' })
  mfaBackupCodeHashes: string[];

  /**
   * Currency this merchant is paid out in, if different from whatever
   * currency a given charge was made in — e.g. a US-based platform paying
   * a EUR-settled merchant. Null (the default) means "settle in whatever
   * currency was charged," the only behavior that existed before this —
   * every existing merchant keeps that behavior unless this is set
   * explicitly. Only affects the MERCHANT ledger entry booked at
   * charge/capture time; see
   * LedgerOutboxEvent.createChargeEntries()'s settlementConversion param
   * and docs/business-domain/ledger-and-settlement.md.
   */
  // Same reason as mfaSecretCiphertext's comment above — explicit
  // type: 'varchar' required once the TS type includes `| null`.
  @Column({ name: 'settlement_currency', type: 'varchar', nullable: true, length: 3 })
  settlementCurrency?: string | null;

  /**
   * Risk-based reserve, in basis points of each charge's net amount (after
   * the platform fee) — 1000 = 10% withheld into a per-merchant RESERVE
   * ledger account instead of paid out immediately, released back after
   * reserveHoldDays. Defaults to 0 (no reserve), matching every merchant's
   * behavior before this existed. Deliberately a directly-configurable
   * rate per merchant, same idiom as platformFeeBps, rather than a
   * `riskTier` enum mapped to a fixed table of rates — an operator (or
   * RiskTieringService, see riskTierAutoManaged below) setting "this
   * merchant holds 8%" needs no enum this codebase would have to keep in
   * sync with the tiering thresholds. Only affects future charges — see
   * docs/business-domain/ledger-and-settlement.md.
   */
  @Column({ name: 'reserve_bps', type: 'int', default: 0 })
  reserveBps: number;

  /** How long a reserve hold sits before ReserveService's release sweep can pay it out. Meaningless (never read) while reserveBps is 0. */
  @Column({ name: 'reserve_hold_days', type: 'int', default: 0 })
  reserveHoldDays: number;

  /**
   * When true (the default for every merchant), RiskTieringService's daily
   * sweep may overwrite reserveBps/reserveHoldDays based on this
   * merchant's trailing dispute/chargeback history — see that service's
   * docblock for the (deliberately simple, documented-as-illustrative)
   * thresholds. Automatically flipped to false the moment an operator
   * sets a reserve policy by hand (PATCH .../reserve-policy) — a manual
   * override should stick until explicitly re-enabled
   * (PATCH .../risk-tier-auto), the same "manual input pauses automation"
   * behavior a thermostat or autoscaler uses — the next sweep tick should
   * never silently clobber it.
   */
  @Column({ name: 'risk_tier_auto_managed', default: true })
  riskTierAutoManaged: boolean;

  /**
   * ISO 18245 Merchant Category Code, set by an operator
   * (PATCH .../mcc-code) — not self-declared by the merchant, same
   * "platform sets it on the merchant's behalf" posture as
   * platformFeeBps/reserveBps. Null (the default, every merchant before
   * this existed) means RiskTieringService treats industryRiskCategory
   * as UNKNOWN — no risk escalation either way. See mcc-risk-lookup.ts.
   */
  @Column({ name: 'mcc_code', type: 'varchar', nullable: true })
  mccCode?: string | null;

  /**
   * Denormalized from mccCode via mcc-risk-lookup.ts at the moment
   * mccCode is set — stored rather than looked up fresh on every
   * RiskTieringService evaluation so a future change to the lookup
   * table's classifications doesn't silently rewrite risk history for
   * evaluations that already ran under the old classification. Defaults
   * to 'UNKNOWN' (no mccCode set), which RiskTieringService never
   * escalates on.
   */
  @Column({ name: 'industry_risk_category', type: 'varchar', default: 'UNKNOWN' })
  industryRiskCategory: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';

  /**
   * Marketplace role. Every merchant defaults to 'PLATFORM' (a flat peer,
   * the only shape that existed before this) — 'CONNECTED' marks a
   * sub-merchant onboarded *under* a platform merchant (see
   * platformMerchantId below), whose payouts a platform charge can route
   * a portion of directly via POST /payments/charge's `splits`. There's no
   * behavioral difference between a 'PLATFORM' merchant that never uses
   * splits and a merchant from before this existed.
   */
  @Column({ name: 'account_type', type: 'varchar', default: 'PLATFORM' })
  accountType: 'PLATFORM' | 'CONNECTED';

  /**
   * Set only when accountType is 'CONNECTED' — the parent platform
   * merchant's business-facing merchantId (not its internal uuid, same
   * convention as every other merchantId reference in this codebase). A
   * charge's `splits` may only route funds to a CONNECTED merchant whose
   * platformMerchantId matches the charging merchant — see
   * ChargeLedgerParamsResolverService.resolve()'s SPLIT_RECIPIENT_INVALID
   * check. Deliberately one level deep only: a CONNECTED merchant can't
   * itself have connected accounts (MerchantService.createMerchant()
   * rejects that), the same "platform vs. seller" shape Stripe Connect and
   * Adyen for Platforms use, rather than an arbitrary org tree.
   */
  // Explicit type: 'varchar' — same reason as mfaSecretCiphertext's
  // comment above (TypeScript's `string | null` union collapses to bare
  // Object in TypeORM's reflected design:type metadata without this).
  @Column({ name: 'platform_merchant_id', type: 'varchar', nullable: true })
  platformMerchantId?: string | null;

  /**
   * Rolling reserve applied at *payout* time, in basis points — distinct
   * from reserveBps/reserveHoldDays above, which apply at *charge* time to
   * whichever merchant is doing the charging. A CONNECTED merchant that
   * also charges directly (nothing stops one from having its own API
   * credentials) could reasonably want a different rate for "money I
   * charged myself" versus "money a platform routed to me via a split" —
   * reusing reserveBps for both would conflate two genuinely different
   * money flows. Only read by PayoutService.runSweep(), and only for
   * CONNECTED merchants; meaningless on a PLATFORM merchant, since
   * marketplace payout scheduling doesn't apply to a platform's own
   * charges. See docs/business-domain/ledger-and-settlement.md#marketplace-splits.
   */
  @Column({ name: 'payout_reserve_bps', type: 'int', default: 0 })
  payoutReserveBps: number;

  /** How long a payout's withheld rolling reserve sits before PayoutService's release sweep can free it. Meaningless while payoutReserveBps is 0. */
  @Column({ name: 'payout_reserve_hold_days', type: 'int', default: 0 })
  payoutReserveHoldDays: number;

  /**
   * This merchant's default rail preference for its *net amount* payout
   * transfer — `STANDARD` (whatever `BANK_TRANSFER_PROVIDER` is globally
   * bound to) or `INSTANT` (a real, separately-selectable rail settling
   * in minutes for a premium fee — see `PayoutRail`'s own docblock in
   * `payout.aggregate.ts`). `PayoutService.initiateTransfer()`'s
   * explicit per-call override always wins over this default; this is
   * just what the scheduled sweep (`initiateEligibleTransfers()`) uses
   * when no override is given. Only meaningful for a `CONNECTED`
   * merchant, same scoping as `payoutReserveBps` above.
   */
  @Column({ name: 'payout_rail', type: 'varchar', default: 'STANDARD' })
  payoutRail: 'STANDARD' | 'INSTANT';

  /**
   * Onboarding/KYC review status — only meaningful for a `CONNECTED`
   * merchant. Defaults to `NOT_STARTED` for every merchant (existing
   * `PLATFORM` merchants are unaffected — nothing reads this field for
   * them). Gates *payouts* only, leaving charges unaffected — a `CONNECTED` merchant can
   * still receive split credits into its ledger balance before KYC
   * clears (`PayoutService.runSweep()` still creates a `Payout` for it,
   * just marked `kycBlocked`), the same `charges_enabled`/
   * `payouts_enabled` distinction real Stripe Connect draws. See
   * MerchantService.submitKyc() and
   * docs/business-domain/marketplace-and-payouts.md#connected-account-kyc.
   * `PENDING_REVIEW` sits between `NOT_STARTED` and `VERIFIED`/`REJECTED`
   * for a real, async-reviewing provider (`PersonaKycProviderAdapter`) —
   * `MockKYCProviderAdapter` skips it entirely (`NOT_STARTED` ->
   * `VERIFIED`/`REJECTED` in one call, same as before this state
   * existed) since it resolves synchronously.
   */
  @Column({ name: 'kyc_status', type: 'varchar', default: 'NOT_STARTED' })
  kycStatus: 'NOT_STARTED' | 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED';

  /** Captured at KYC submission time — never shown back except in the merchant's own summary, same posture as any other identity field. */
  @Column({ name: 'kyc_legal_name', type: 'varchar', nullable: true })
  kycLegalName?: string | null;

  @Column({ name: 'kyc_tax_id', type: 'varchar', nullable: true })
  kycTaxId?: string | null;

  /**
   * Set when `kycStatus` becomes `PENDING_REVIEW` — the provider's own
   * application id, used to look this merchant back up when
   * `POST /webhooks/kyc` reports a decision (`MerchantService.confirmKyc()`).
   * `null` whenever `kycStatus` isn't `PENDING_REVIEW` (a synchronous
   * mock decision never sets this at all).
   */
  @Column({ name: 'kyc_application_id', type: 'varchar', nullable: true })
  @Index()
  kycApplicationId?: string | null;

  /**
   * KYB (Know Your Business) review status — structurally identical to
   * `kycStatus` but answers a different question: not "is this
   * individual who they say they are" but "is this business real,
   * registered, and who actually owns/controls it." Only meaningful for
   * a `CONNECTED` merchant, same scope as `kycStatus`. Deliberately does
   * **not** gate payouts the way `kycStatus` does — see
   * docs/business-domain/merchants.md#step-3--kyb-for-connected-merchants-only
   * for why this is captured as an underwriting data point for now,
   * instead of being wired into an automated gate, matching this codebase's own
   * "visibility first, automation later" posture for a new signal.
   */
  @Column({ name: 'kyb_status', type: 'varchar', default: 'NOT_STARTED' })
  kybStatus: 'NOT_STARTED' | 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED';

  @Column({ name: 'kyb_legal_name', type: 'varchar', nullable: true })
  kybLegalName?: string | null;

  @Column({ name: 'kyb_tax_id', type: 'varchar', nullable: true })
  kybTaxId?: string | null;

  @Column({ name: 'kyb_country', type: 'varchar', nullable: true })
  kybCountry?: string | null;

  /**
   * Beneficial owners (name + ownership percentage) submitted with this
   * KYB application, if any — real UBO regulations (FinCEN's CDD Rule,
   * EU AMLD) generally require identifying anyone at or above a 25%
   * ownership threshold; this field only records that data without
   * enforcing it. **Retention policy for this field remains an open question** — see
   * docs/business-domain/merchants.md's KYB section: this is exactly the
   * kind of PII a real deployment needs a documented retention period
   * for (docs/compliance/data-retention.md), which this pass captures
   * the data to support but doesn't itself resolve.
   */
  @Column({ name: 'kyb_beneficial_owners', type: 'jsonb', nullable: true })
  kybBeneficialOwners?: { name: string; ownershipPercentage: number }[] | null;

  @Column({ name: 'kyb_application_id', type: 'varchar', nullable: true })
  @Index()
  kybApplicationId?: string | null;

  /**
   * Which channel `DisputeNotificationDispatcherService` uses for this
   * merchant's `dispute.created`/`dispute.resolved` notifications.
   * Defaults to `WEBHOOK` — the only channel that requires no
   * merchant-side setup beyond a URL (unlike Slack, which needs an
   * Incoming Webhook already configured in their workspace, or email,
   * which needs a real transactional-email provider in production).
   * See `disputeNotificationTarget` below and
   * docs/business-domain/disputes.md.
   */
  @Column({ name: 'dispute_notification_channel', type: 'varchar', default: 'WEBHOOK' })
  disputeNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  /**
   * The channel-specific destination: a webhook URL, a Slack Incoming
   * Webhook URL, or an email address, depending on
   * `disputeNotificationChannel`. `null` (the default for every
   * merchant created before this existed, and any merchant that hasn't
   * configured one) means "nothing to notify" —
   * `DisputeNotificationDispatcherService.notify()` skips silently
   * rather than sending to an empty/wrong destination.
   */
  @Column({ name: 'dispute_notification_target', type: 'varchar', nullable: true })
  disputeNotificationTarget?: string | null;

  /**
   * Same shape as `disputeNotificationChannel` but for
   * `SubscriptionNotificationDispatcherService`'s
   * `subscription.past_due`/`subscription.canceled` notifications —
   * kept as an independent field rather than shared with disputes, since a
   * merchant might reasonably want (e.g.) Slack for disputes and email
   * for billing/dunning events. See `subscriptionNotificationTarget`
   * below.
   */
  @Column({ name: 'subscription_notification_channel', type: 'varchar', default: 'WEBHOOK' })
  subscriptionNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  /**
   * The channel-specific destination for subscription notifications —
   * same "`null` means don't send" semantics as
   * `disputeNotificationTarget`.
   */
  @Column({ name: 'subscription_notification_target', type: 'varchar', nullable: true })
  subscriptionNotificationTarget?: string | null;

  /**
   * PSPs this merchant is allowed to route charges through — see
   * SmartRoutingStrategy.filterAvailableProviders() and
   * PaymentCheckoutSaga.execute(). Defaults to every PSP this system
   * actually has an adapter for (`STRIPE`/`ADYEN` — see
   * PaymentProcessorFactory's constructor), so every existing merchant's
   * routing behavior is unchanged unless this is explicitly narrowed via
   * PATCH .../psp-entitlement. Deliberately `string[]` instead of the payment
   * module's `PSPProvider` type — the merchant module has no reason to
   * depend on the payment module (payment already depends on merchant,
   * never the reverse; see MerchantModule's `exports`), so the known-value
   * set (`STRIPE`/`ADYEN`) is validated at the DTO layer
   * (UpdatePspEntitlementDto) instead of the entity/column.
   */
  @Column({ name: 'enabled_psp_providers', type: 'jsonb', default: '["STRIPE","ADYEN"]' })
  enabledPspProviders: string[];

  /**
   * Passive risk-observation flag — set when this merchant's AMBIGUOUS
   * payment incidents (see PaymentStatus.AMBIGUOUS's docblock) cross
   * either of AmbiguousRiskMonitoringService's two thresholds within a
   * given evaluation (a rolling-24h count, or N consecutive payments all
   * having been AMBIGUOUS). Deliberately does not change how this
   * merchant's charges are processed — no throttling, no forced review —
   * this is visibility only; an active-enforcement layer on top was
   * deliberately deferred pending real data on how often this actually
   * fires.
   */
  @Column({ name: 'ambiguous_risk_flagged', default: false })
  ambiguousRiskFlagged: boolean;

  /**
   * The basis for AmbiguousRiskMonitoringService's daily auto-clear
   * sweep: cleared once AMBIGUOUS_RISK_AUTO_CLEAR_DAYS has passed since
   * this timestamp. Deliberately re-touched to "now" on every *new*
   * AMBIGUOUS incident while already flagged, rather than only set once at
   * initial flagging — the 2-month countdown is meant to measure "how
   * long since this merchant's most recent incident" rather than "how long
   * since they were first flagged," so a merchant with an ongoing
   * trickle of incidents should never auto-clear mid-trickle. Null
   * whenever ambiguousRiskFlagged is false.
   */
  @Column({ name: 'ambiguous_risk_flagged_at', type: 'timestamp', nullable: true })
  ambiguousRiskFlaggedAt?: Date;

  /**
   * Why this merchant is flagged — either an automated summary (e.g.
   * "142 AMBIGUOUS incidents in trailing 24h") or an operator's own
   * stated reason for a manual flag/clear via PATCH .../ambiguous-risk.
   * Explicit type: 'varchar' — see mfaSecretCiphertext's comment above
   * for why a `string | undefined` column needs this.
   */
  @Column({ name: 'ambiguous_risk_flag_reason', type: 'varchar', nullable: true })
  ambiguousRiskFlagReason?: string;

  /**
   * `merchantId` of the ADMIN/OPERATOR account that manually flagged or
   * cleared this merchant via PATCH .../ambiguous-risk — null when the
   * current flag state was set automatically by
   * AmbiguousRiskMonitoringService. Same audit-trail posture as
   * PaymentEntity.ambiguousResolvedBy — a manual override of a
   * risk-relevant flag should always be attributable to who did it.
   */
  @Column({ name: 'ambiguous_risk_flagged_by', type: 'varchar', nullable: true })
  ambiguousRiskFlaggedBy?: string;

  /**
   * When true (the default), AmbiguousRiskMonitoringService's automated
   * flag/auto-clear logic may set ambiguousRiskFlagged for this merchant.
   * Same "manual input pauses automation" behavior as
   * riskTierAutoManaged above — flipped to false the moment an operator
   * flags or clears this merchant by hand
   * (PATCH .../ambiguous-risk), and only re-enabled explicitly
   * (PATCH .../ambiguous-risk-auto).
   */
  @Column({ name: 'ambiguous_risk_auto_managed', default: true })
  ambiguousRiskAutoManaged: boolean;

  /**
   * Passive AML-review observation flag — scoped to
   * `industryRiskCategory === 'HIGH'` merchants only, set when
   * `AmlReviewMonitoringService` sees `AML_REVIEW_HARD_DECLINE_THRESHOLD`
   * hard-decline events (see decline-code-classifier.ts) within a
   * trailing `AML_REVIEW_WINDOW_DAYS` window. Same "visibility only, no
   * automated blocking" posture as `ambiguousRiskFlagged` above — a
   * high-MCC industry's disproportionate money-laundering exposure needs
   * a human to actually look at the merchant instead of an automated block.
   */
  @Column({ name: 'aml_review_flagged', default: false })
  amlReviewFlagged: boolean;

  /** Same re-touch-on-new-incident semantics as ambiguousRiskFlaggedAt above. Null whenever amlReviewFlagged is false. */
  @Column({ name: 'aml_review_flagged_at', type: 'timestamp', nullable: true })
  amlReviewFlaggedAt?: Date;

  /** Same posture as ambiguousRiskFlagReason above. */
  @Column({ name: 'aml_review_flag_reason', type: 'varchar', nullable: true })
  amlReviewFlagReason?: string;

  /** Same posture as ambiguousRiskFlaggedBy above. */
  @Column({ name: 'aml_review_flagged_by', type: 'varchar', nullable: true })
  amlReviewFlaggedBy?: string;

  /** Same "manual input pauses automation" posture as ambiguousRiskAutoManaged above. */
  @Column({ name: 'aml_review_auto_managed', default: true })
  amlReviewAutoManaged: boolean;

  /**
   * Notification channel for AML-review flag trips — independent of
   * disputeNotificationChannel/subscriptionNotificationChannel above,
   * same "each event family picks its own channel" reasoning as those
   * two. Unlike AmbiguousRiskMonitoringService (deliberately silent —
   * see its docblock), a HIGH-industry merchant crossing this threshold
   * is compliance-relevant enough to page someone in real time.
   */
  @Column({ name: 'aml_review_notification_channel', type: 'varchar', default: 'WEBHOOK' })
  amlReviewNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  /** Channel-specific destination for AML-review notifications — same posture as subscriptionNotificationTarget above. */
  @Column({ name: 'aml_review_notification_target', type: 'varchar', nullable: true })
  amlReviewNotificationTarget?: string | null;

  /**
   * Network chargeback-monitoring program standing — the mechanism real
   * card networks implement as Visa's Dispute Monitoring Program (VDMP)
   * and Mastercard's Excessive Chargeback Program (ECP): a merchant
   * whose dispute-to-transaction ratio crosses a published threshold
   * gets flagged, and a worse-crossing merchant gets flagged harder,
   * independent of `riskTierAutoManaged`'s reserve-rate response to the
   * same underlying dispute history. Deliberately a different signal
   * from `RiskTieringService`'s lost-dispute rate: this counts *every*
   * dispute received in the window regardless of outcome (a network
   * penalizes a merchant for a chargeback landing at all — it costs the
   * issuer/network processing overhead whether or not the merchant goes
   * on to win it), where `RiskTieringService` deliberately counts
   * `LOST` disputes only (see that service's own docblock for why). Two
   * different questions: "is this merchant's reserve rate still
   * correctly priced" vs. "is this merchant at risk of a network
   * compliance fine or, eventually, forced termination." See
   * `ChargebackMonitoringService`.
   */
  @Column({ name: 'chargeback_monitoring_tier', type: 'varchar', default: 'NONE' })
  chargebackMonitoringTier: 'NONE' | 'MONITORING' | 'EXCESSIVE';

  /** Same re-touch-on-new-incident semantics as ambiguousRiskFlaggedAt above. Null whenever chargebackMonitoringTier is 'NONE'. */
  @Column({ name: 'chargeback_monitoring_flagged_at', type: 'timestamp', nullable: true })
  chargebackMonitoringFlaggedAt?: Date;

  /** Same posture as amlReviewFlagReason above. */
  @Column({ name: 'chargeback_monitoring_reason', type: 'varchar', nullable: true })
  chargebackMonitoringReason?: string;

  /** Same posture as amlReviewFlaggedBy above. */
  @Column({ name: 'chargeback_monitoring_flagged_by', type: 'varchar', nullable: true })
  chargebackMonitoringFlaggedBy?: string;

  /** Same "manual input pauses automation" posture as amlReviewAutoManaged above. */
  @Column({ name: 'chargeback_monitoring_auto_managed', default: true })
  chargebackMonitoringAutoManaged: boolean;

  /** Same "each event family picks its own channel" reasoning as amlReviewNotificationChannel above. */
  @Column({ name: 'chargeback_monitoring_notification_channel', type: 'varchar', default: 'WEBHOOK' })
  chargebackMonitoringNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  /** Channel-specific destination for chargeback-monitoring notifications — same posture as amlReviewNotificationTarget above. */
  @Column({ name: 'chargeback_monitoring_notification_target', type: 'varchar', nullable: true })
  chargebackMonitoringNotificationTarget?: string | null;

  /**
   * Real-world legal identity, captured optionally at `POST
   * /admin/merchants` — unlike `name` (a display name never treated as
   * verified), this is what sanctions/watchlist screening runs against
   * at full confidence. Distinct from `kycLegalName`/`kycTaxId` below:
   * those are CONNECTED-only, captured at KYC submission, and gate
   * payouts; these apply to every merchant regardless of `accountType`
   * and exist purely to support the sanctions check, which is a legal
   * obligation independent of marketplace role. `submitKyc()` also
   * updates these two fields from the freshly submitted `legalName` —
   * the more authoritative source, once it exists — and re-screens at
   * full confidence. See
   * docs/business-domain/merchants.md#step-1--identity-capture-and-sanctions-screening-at-creation.
   */
  @Column({ name: 'legal_name', type: 'varchar', nullable: true })
  legalName?: string | null;

  @Column({ name: 'tax_id', type: 'varchar', nullable: true })
  taxId?: string | null;

  /**
   * This merchant's own country of tax residency/registration (ISO
   * 3166-1 alpha-2) — distinct from `kybCountry` above, which is
   * CONNECTED-only and captured at KYB submission. Every merchant
   * (`PLATFORM` or `CONNECTED`) can set this, since it's needed for
   * `TaxForm1099KService` to know which merchants are even in scope for
   * a US 1099-K (a `PLATFORM` merchant, the common case, never goes
   * through KYB at all, so `kybCountry` is routinely null for exactly
   * the merchants this matters most for). `null` means "unknown" — the
   * annual 1099-K sweep skips a merchant it can't confirm is US-based
   * rather than guessing; an operator can still force-generate for a
   * specific merchant on demand regardless. See
   * docs/business-domain/merchants.md and
   * docs/technical/compliance-certification-roadmap.md#1099-k-information-return-reporting.
   */
  @Column({ name: 'country', type: 'varchar', nullable: true, length: 2 })
  country?: string | null;

  /**
   * Sanctions/watchlist screening outcome. `NOT_SCREENED` only occurs
   * for a merchant that predates this field (a migration doesn't
   * retroactively screen existing rows — see
   * `SanctionsScreeningSweepService`'s docblock for why the weekly sweep
   * *does* pick these up going forward). `HIT` blocks the action that
   * would have produced it (`createMerchant()`/`submitKyc()` both throw
   * before persisting anything) — a `HIT` value stored here only ever
   * comes from the periodic sweep discovering a merchant that was
   * `CLEAR`/`POTENTIAL_MATCH` at onboarding but has since appeared on
   * the list. See
   * docs/business-domain/risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening.
   */
  @Column({ name: 'sanctions_screening_status', type: 'varchar', default: 'NOT_SCREENED' })
  sanctionsScreeningStatus: 'NOT_SCREENED' | 'CLEAR' | 'POTENTIAL_MATCH' | 'HIT';

  /**
   * Whether the most recent screening ran against a real `legalName`
   * (`FULL`) or fell back to the display `name` because no `legalName`
   * was ever supplied (`DEGRADED`) — a weaker signal, good enough to
   * catch an obvious exact-name match, but no substitute for a real
   * legal name. `null` whenever `sanctionsScreeningStatus` is
   * `NOT_SCREENED`.
   */
  @Column({ name: 'sanctions_screening_confidence', type: 'varchar', nullable: true })
  sanctionsScreeningConfidence?: 'FULL' | 'DEGRADED' | null;

  @Column({ name: 'sanctions_screened_at', type: 'timestamp', nullable: true })
  sanctionsScreenedAt?: Date | null;

  /** Human-readable evidence for a reviewer — the matched list entry's display name and match score, e.g. "USAMA BIN LADIN (score=0.941)". Null when CLEAR. */
  @Column({ name: 'sanctions_match_details', type: 'varchar', nullable: true })
  sanctionsMatchDetails?: string | null;

  /**
   * Set by `PATCH /admin/merchants/:id/sanctions-review` — an operator's
   * determination on a `POTENTIAL_MATCH`/`HIT` (false positive vs.
   * confirmed). Unlike `ambiguousRiskFlaggedBy`/`amlReviewFlaggedBy`,
   * recording this does **not** pause automatic re-screening — see
   * `sanctionsReviewResolution`'s docblock for why.
   */
  @Column({ name: 'sanctions_reviewed_by', type: 'varchar', nullable: true })
  sanctionsReviewedBy?: string | null;

  @Column({ name: 'sanctions_reviewed_at', type: 'timestamp', nullable: true })
  sanctionsReviewedAt?: Date | null;

  /**
   * `CLEARED` (false positive) or `CONFIRMED` (a real match, escalated
   * outside this system). Deliberately doesn't disable future
   * screening the way `riskTierAutoManaged`/`ambiguousRiskAutoManaged`/
   * `amlReviewAutoManaged` disable their sweeps on manual override — a
   * cleared false positive today is a determination about *this specific
   * match*, rather than a request to stop checking this merchant at all; the
   * next scheduled sweep still runs and may find a genuinely new match.
   */
  @Column({ name: 'sanctions_review_resolution', type: 'varchar', nullable: true })
  sanctionsReviewResolution?: 'CLEARED' | 'CONFIRMED' | null;

  /**
   * Notification channel for sanctions-screening events — independent
   * of every other `*NotificationChannel` field, same "each event
   * family picks its own channel" reasoning as
   * `amlReviewNotificationChannel`. Fires for `POTENTIAL_MATCH`/`HIT`,
   * never for `CLEAR`.
   */
  @Column({ name: 'sanctions_notification_channel', type: 'varchar', default: 'WEBHOOK' })
  sanctionsNotificationChannel: 'EMAIL' | 'SLACK' | 'WEBHOOK';

  @Column({ name: 'sanctions_notification_target', type: 'varchar', nullable: true })
  sanctionsNotificationTarget?: string | null;

  /**
   * Whether `isActive = false` on this merchant means a real-network
   * card-scheme termination ("terminated for cause" — fraud, laundering,
   * excessive chargebacks, ...) rather than an ordinary deactivation
   * (`PATCH .../status`, voluntary account closure, a credential
   * rotation side-effect, etc.). Mastercard's MATCH ("Member Alert To
   * Control High-risk Merchants") file is the real-world reason this
   * distinction exists at all: only a for-cause termination gets
   * reported into it (see `MatchReportingPort`), and every future
   * acquirer doing their own due diligence on this merchant checks that
   * file. `isActive` itself doesn't carry this information — it's set
   * to `false` identically either way — so this flag (and the fields
   * below it) exist purely to capture *why*, set only by
   * `MerchantService.terminateForCause()`.
   */
  @Column({ name: 'match_terminated_for_cause', default: false })
  matchTerminatedForCause: boolean;

  /** One of `MATCH_REASON_CODES` (match-reason-code.ts) — null unless matchTerminatedForCause is true. */
  @Column({ name: 'match_reason_code', type: 'varchar', nullable: true })
  matchReasonCode?: string | null;

  /** Free-text explanation alongside matchReasonCode — same audit-trail posture as amlReviewFlagReason. */
  @Column({ name: 'match_reason', type: 'varchar', nullable: true })
  matchReason?: string | null;

  @Column({ name: 'match_terminated_by', type: 'varchar', nullable: true })
  matchTerminatedBy?: string | null;

  @Column({ name: 'match_terminated_at', type: 'timestamp', nullable: true })
  matchTerminatedAt?: Date | null;

  /**
   * Null until `MatchReportingPort.report()` actually succeeds —
   * deliberately distinct from `matchTerminatedAt` (the termination
   * decision itself), because the two can legitimately drift apart: the
   * termination is recorded first, unconditionally, then the network
   * filing is attempted in a try/catch a reporting-provider outage must
   * never roll back or block — same "side-effect failure never masks
   * the already-correctly-recorded state" posture as every notification
   * dispatcher in this codebase. `POST .../match/report` retries the
   * filing on its own, without reversing or repeating the termination,
   * whenever this stays null.
   */
  @Column({ name: 'match_reported_at', type: 'timestamp', nullable: true })
  matchReportedAt?: Date | null;

  @Column({ name: 'match_report_id', type: 'varchar', nullable: true })
  matchReportId?: string | null;

  /**
   * Free-form business context an operator needs but has nowhere else
   * to put — who the account contact is, special terms negotiated, past
   * known issues/escalations. Deliberately **not** structured (no
   * separate "contact"/"terms"/"incident" fields) — same "minimize
   * scope now, add real categories later if a concrete need shows up"
   * posture as `docs/compliance/data-retention.md`'s legal-hold field.
   * Set via `PATCH /admin/merchants/:merchantId/operational-notes`.
   * "who/when" audit pair named the same way as `sanctionsReviewedBy`/
   * `sanctionsReviewedAt` above — not a new naming convention.
   */
  @Column({ name: 'operational_notes', type: 'text', nullable: true })
  operationalNotes?: string | null;

  @Column({ name: 'operational_notes_updated_by', type: 'varchar', nullable: true })
  operationalNotesUpdatedBy?: string | null;

  @Column({ name: 'operational_notes_updated_at', type: 'timestamp', nullable: true })
  operationalNotesUpdatedAt?: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
