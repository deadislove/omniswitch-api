import { Money } from '../value-objects/money.vo';

export type LedgerEntryType = 'DEBIT' | 'CREDIT';
export type OutboxStatus = 'PENDING' | 'PUBLISHED' | 'FAILED';

/**
 * Double-Entry Bookkeeping Ledger Entry
 * Every financial transaction must have balanced debit/credit entries.
 */
export interface LedgerEntry {
  accountId: string;
  accountType:
    | 'MERCHANT'
    | 'PLATFORM'
    | 'PSP_SETTLEMENT'
    | 'FEE'
    | 'RESERVE'
    | 'FX_CLEARING'
    /**
     * Money received from a BNPL provider (Klarna) at order capture —
     * a deliberately separate account from `PSP_SETTLEMENT`, since this
     * is a fundamentally different settlement rail (the BNPL provider
     * pays the merchant upfront and collects installments from the
     * customer itself, rather than a card network authorizing a
     * cardholder's bank to move money) — see `BnplOrder`'s own docblock
     * and `createBnplCaptureEntries()`/`createBnplRefundEntries()`
     * below.
     */
    | 'BNPL_SETTLEMENT'
    /**
     * The BNPL provider's own merchant fee (real Klarna charges roughly
     * 3-6% + a fixed fee depending on market/plan — see
     * `domain/services/bnpl-fee.ts`) — a distinct line item from this
     * platform's own `FEE` account, since it's a cost Klarna charges
     * regardless of whatever this platform charges on top.
     */
    | 'BNPL_PROVIDER_FEE';
  entryType: LedgerEntryType;
  amount: Money;
  description: string;
}

/**
 * Ledger Outbox Event
 * Implements the Transactional Outbox Pattern for reliable event publishing.
 * Written atomically with the Payment Intent in the same DB transaction.
 */
export class LedgerOutboxEvent {
  private constructor(
    public readonly id: string,
    public readonly paymentId: string,
    public readonly eventType: string,
    public readonly entries: LedgerEntry[],
    public readonly status: OutboxStatus,
    public readonly createdAt: Date,
    public readonly processedAt?: Date,
    public readonly retryCount: number = 0,
    public readonly lastError?: string,
  ) {
    this.validateDoubleEntry(entries);
  }

  static create(params: {
    id: string;
    paymentId: string;
    eventType: string;
    entries: LedgerEntry[];
  }): LedgerOutboxEvent {
    return new LedgerOutboxEvent(params.id, params.paymentId, params.eventType, params.entries, 'PENDING', new Date());
  }

  static reconstitute(params: {
    id: string;
    paymentId: string;
    eventType: string;
    entries: LedgerEntry[];
    status: OutboxStatus;
    createdAt: Date;
    processedAt?: Date;
    retryCount?: number;
    lastError?: string;
  }): LedgerOutboxEvent {
    return new LedgerOutboxEvent(
      params.id,
      params.paymentId,
      params.eventType,
      params.entries,
      params.status,
      params.createdAt,
      params.processedAt,
      params.retryCount ?? 0,
      params.lastError,
    );
  }

  /**
   * Validates double-entry bookkeeping invariant:
   * Total debits must equal total credits for the same currency.
   */
  private validateDoubleEntry(entries: LedgerEntry[]): void {
    const byCurrency = new Map<string, { debits: bigint; credits: bigint }>();

    for (const entry of entries) {
      const code = entry.amount.currency.code;
      if (!byCurrency.has(code)) {
        byCurrency.set(code, { debits: 0n, credits: 0n });
      }
      const bal = byCurrency.get(code)!;
      if (entry.entryType === 'DEBIT') {
        bal.debits += entry.amount.amountMinorUnits;
      } else {
        bal.credits += entry.amount.amountMinorUnits;
      }
    }

    for (const [currency, { debits, credits }] of byCurrency) {
      if (debits !== credits) {
        throw new Error(`Double-entry imbalance for ${currency}: debits=${debits}, credits=${credits}`);
      }
    }
  }

  /**
   * Factory: Create charge ledger entries for a payment
   * Merchant account is debited, platform receives credit (settlement)
   *
   * `settlementConversion` books the merchant's payout leg in a different
   * currency than the charge (see FXRateProviderPort) — e.g. a merchant
   * charged in USD but settled in EUR. This can't just be a third entry
   * in the charge-currency group above: validateDoubleEntry() balances
   * debits/credits *per currency*, and a payout leg in a different
   * currency than the charge would leave that group permanently
   * unbalanced. Instead it's two separately-balanced legs linked by an
   * FX_CLEARING account — standard double-entry treatment for a currency
   * conversion rather than a special case bolted onto validateDoubleEntry() itself:
   *   - Charge-currency group: PSP_SETTLEMENT debit, FEE credit,
   *     FX_CLEARING credit (net amount) — still balances exactly as before.
   *   - Settlement-currency group: FX_CLEARING debit, MERCHANT credit
   *     (converted net amount) — balances on its own.
   *
   * `reserveHold` withholds a slice of the net amount into a per-merchant
   * RESERVE account instead of paying it out immediately (see
   * MerchantEntity.reserveBps/reserveHoldDays and the ReserveHold
   * aggregate that tracks when it becomes releasable). Always taken out of
   * the *charge*-currency net amount, before any settlement conversion —
   * a reserve is the platform temporarily not paying out funds it already
   * holds in the charge currency — a distinct concern from
   * currency conversion. That composes cleanly with settlementConversion above: the
   * RESERVE credit is just a fourth entry in the charge-currency group
   * (which still balances, since it's carved out of the same net amount
   * that would otherwise have gone entirely to MERCHANT or FX_CLEARING),
   * and everything downstream of "net amount" — the FX_CLEARING/MERCHANT
   * legs — uses net-of-reserve instead of the full net amount.
   *
   * `surcharge` is a consumer-facing card-fee add-on rather than sale
   * revenue — it books as its own MERCHANT credit, entirely outside the
   * fee/reserve/split flow below (never reduced by `platformFee`, never
   * held by `reserveHold`, never divided by `splits`), and inflates the
   * `PSP_SETTLEMENT` debit by the same amount, since that's the actual
   * total debited from the cardholder's card. See
   * `docs/business-domain/ledger-and-settlement.md`'s surcharge section
   * for the full rationale, including why refund interaction with
   * surcharge is explicitly out of scope for now.
   *
   * `splits` divides the (net-of-fee, net-of-reserve) payout amount across
   * one or more CONNECTED merchants instead of crediting all of it to
   * `params.merchantId` — a marketplace charge routing part of its
   * proceeds directly to the sellers who actually fulfilled it. Each split
   * is its own MERCHANT credit, keyed by the recipient's own merchantId;
   * whatever's left after all splits still goes to `params.merchantId` (a
   * split doesn't have to add up to the full payout — see
   * ChargeLedgerParamsResolverService.resolve()'s SPLIT_EXCEEDS_NET_AMOUNT
   * check for why it never exceeds it). `splits` and `settlementConversion`
   * can now coexist: each split may carry its *own* `settlementConversion`
   * (that recipient's own settlement currency, independent rate), and the
   * top-level `settlementConversion` — if present — converts whatever's
   * left over after all splits (`remaining` below) rather than the full payout.
   * A charge with no splits is just the degenerate case where `remaining`
   * equals the whole payout. This method doesn't re-validate the split
   * amounts/recipients, it trusts ChargeLedgerParamsResolverService.resolve()
   * already did.
   */
  static createChargeEntries(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    amount: Money;
    platformFee: Money;
    settlementConversion?: {
      convertedNetAmount: Money;
      rate: number;
      provider: string;
    };
    reserveHold?: {
      amount: Money;
    };
    splits?: {
      merchantId: string;
      amount: Money;
      settlementConversion?: {
        convertedAmount: Money;
        rate: number;
        provider: string;
      };
    }[];
    surcharge?: Money;
  }): LedgerOutboxEvent {
    const netAmount = params.amount.subtract(params.platformFee);
    const payoutAmount = params.reserveHold ? netAmount.subtract(params.reserveHold.amount) : netAmount;
    const pspSettlementAmount = params.surcharge ? params.amount.add(params.surcharge) : params.amount;

    const entries: LedgerEntry[] = [
      {
        accountId: 'PSP_SETTLEMENT_ACCOUNT',
        accountType: 'PSP_SETTLEMENT',
        entryType: 'DEBIT',
        amount: pspSettlementAmount,
        description: `PSP settlement debit for payment ${params.paymentId}`,
      },
      {
        accountId: 'PLATFORM_FEE_ACCOUNT',
        accountType: 'FEE',
        entryType: 'CREDIT',
        amount: params.platformFee,
        description: `Platform fee for payment ${params.paymentId}`,
      },
    ];

    if (params.surcharge && !params.surcharge.isZero()) {
      entries.push({
        accountId: params.merchantId,
        accountType: 'MERCHANT',
        entryType: 'CREDIT',
        amount: params.surcharge,
        description: `Surcharge collected (passed through to merchant) for payment ${params.paymentId}`,
      });
    }

    if (params.reserveHold) {
      entries.push({
        accountId: `${params.merchantId}_RESERVE`,
        accountType: 'RESERVE',
        entryType: 'CREDIT',
        amount: params.reserveHold.amount,
        description: `Reserve withheld from payment ${params.paymentId}`,
      });
    }

    let remaining = payoutAmount;
    for (const split of params.splits ?? []) {
      remaining = remaining.subtract(split.amount);
      if (split.settlementConversion) {
        const { convertedAmount, rate, provider } = split.settlementConversion;
        const fxDescription =
          `FX conversion (split) ${split.amount.currency.code}->${convertedAmount.currency.code} ` +
          `@ ${rate} (${provider}) for payment ${params.paymentId}`;
        entries.push(
          {
            accountId: 'FX_CLEARING_ACCOUNT',
            accountType: 'FX_CLEARING',
            entryType: 'CREDIT',
            amount: split.amount,
            description: fxDescription,
          },
          {
            accountId: 'FX_CLEARING_ACCOUNT',
            accountType: 'FX_CLEARING',
            entryType: 'DEBIT',
            amount: convertedAmount,
            description: fxDescription,
          },
          {
            accountId: split.merchantId,
            accountType: 'MERCHANT',
            entryType: 'CREDIT',
            amount: convertedAmount,
            description: `Marketplace split payout (settled in ${convertedAmount.currency.code}) for payment ${params.paymentId}`,
          },
        );
      } else {
        entries.push({
          accountId: split.merchantId,
          accountType: 'MERCHANT',
          entryType: 'CREDIT',
          amount: split.amount,
          description: `Marketplace split payout for payment ${params.paymentId}`,
        });
      }
    }

    if (!remaining.isZero()) {
      if (params.settlementConversion) {
        const { convertedNetAmount, rate, provider } = params.settlementConversion;
        const fxDescription =
          `FX conversion ${remaining.currency.code}->${convertedNetAmount.currency.code} ` +
          `@ ${rate} (${provider}) for payment ${params.paymentId}`;
        entries.push(
          {
            accountId: 'FX_CLEARING_ACCOUNT',
            accountType: 'FX_CLEARING',
            entryType: 'CREDIT',
            amount: remaining,
            description: fxDescription,
          },
          {
            accountId: 'FX_CLEARING_ACCOUNT',
            accountType: 'FX_CLEARING',
            entryType: 'DEBIT',
            amount: convertedNetAmount,
            description: fxDescription,
          },
          {
            accountId: params.merchantId,
            accountType: 'MERCHANT',
            entryType: 'CREDIT',
            amount: convertedNetAmount,
            description: `Payment received (settled in ${convertedNetAmount.currency.code}) for payment ${params.paymentId}`,
          },
        );
      } else {
        entries.push({
          accountId: params.merchantId,
          accountType: 'MERCHANT',
          entryType: 'CREDIT',
          amount: remaining,
          description:
            params.splits && params.splits.length > 0
              ? `Payment received (after marketplace split) for payment ${params.paymentId}`
              : `Payment received for payment ${params.paymentId}`,
        });
      }
    }

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.paymentId,
      eventType: 'PAYMENT_CHARGED',
      entries,
    });
  }

  /**
   * Factory: Release a previously-withheld reserve amount back to the
   * merchant — the offsetting entry to the RESERVE credit
   * createChargeEntries() books above. Always a same-currency, two-entry
   * balance (no FX_CLEARING involved): a reserve is released in whatever
   * currency it was withheld in, regardless of whether the merchant now
   * has a settlement currency configured — see ReserveService's docblock
   * for why re-converting at release time is out of scope here.
   */
  static createReserveReleaseEntries(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    amount: Money;
  }): LedgerOutboxEvent {
    const entries: LedgerEntry[] = [
      {
        accountId: `${params.merchantId}_RESERVE`,
        accountType: 'RESERVE',
        entryType: 'DEBIT',
        amount: params.amount,
        description: `Reserve released for payment ${params.paymentId}`,
      },
      {
        accountId: params.merchantId,
        accountType: 'MERCHANT',
        entryType: 'CREDIT',
        amount: params.amount,
        description: `Reserve released for payment ${params.paymentId}`,
      },
    ];

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.paymentId,
      eventType: 'RESERVE_RELEASED',
      entries,
    });
  }

  /**
   * Factory: Withhold *more* into an already-`HELD` reserve — the
   * opposite direction of createReserveReleaseEntries() above. Booked
   * when RiskTieringService escalates a merchant's tier while one of
   * their charges is still holding a reserve at the *old*, lower rate
   * (see ReserveService.topUpHeldReservesForMerchant()) — the merchant's
   * MERCHANT balance already received the full net amount at charge
   * time (net of the original, smaller reserve slice), so topping up the
   * reserve now means clawing part of that back, same direction a
   * platform pulling money it's already credited would take in any other
   * ledger.
   */
  static createReserveTopUpEntries(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    amount: Money;
  }): LedgerOutboxEvent {
    const entries: LedgerEntry[] = [
      {
        accountId: params.merchantId,
        accountType: 'MERCHANT',
        entryType: 'DEBIT',
        amount: params.amount,
        description: `Reserve topped up (risk tier escalation) for payment ${params.paymentId}`,
      },
      {
        accountId: `${params.merchantId}_RESERVE`,
        accountType: 'RESERVE',
        entryType: 'CREDIT',
        amount: params.amount,
        description: `Reserve topped up (risk tier escalation) for payment ${params.paymentId}`,
      },
    ];

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.paymentId,
      eventType: 'RESERVE_TOPPED_UP',
      entries,
    });
  }

  /**
   * Factory: Create refund ledger entries.
   *
   * `settlementConversion` — present when the *original charge* this
   * refund belongs to was settlement-converted (see
   * PaymentAggregate.recordSettlementConversion()). Without it, a refund
   * against a merchant who was actually paid out in a different currency
   * would debit their MERCHANT account in the *charge* currency while
   * their real balance sits in the *settlement* currency — two ledger
   * lines that never net against each other, silently leaving the
   * merchant either short-refunded or over-refunded depending on which
   * way the rate moved since the charge. Uses the *original* charge-time
   * rate rather than a fresh one — refunding at a different rate than the money
   * was paid out at would just create a new mismatch instead of fixing
   * the old one. Same two-leg-via-FX_CLEARING shape as
   * createChargeEntries()'s settlementConversion, just with every entry
   * type flipped (this reverses a payout instead of creating one):
   *   - Charge-currency group: PSP_SETTLEMENT credit, FX_CLEARING debit
   *     (refund amount) — balances on its own.
   *   - Settlement-currency group: FX_CLEARING credit, MERCHANT debit
   *     (converted refund amount) — balances on its own.
   *
   * `splits`/`originalChargeAmount` — present when the *original charge*
   * routed part of its proceeds to CONNECTED merchants (see
   * PaymentAggregate.recordSplits()). Without these, a refund of a split
   * payment would debit only the charging (platform) merchant for the
   * full amount, even though part of that money was never credited to the
   * platform in the first place — see this method's `splits` param
   * docblock below for the proportional-reversal math. `splits` and
   * `settlementConversion` can now coexist (mirroring createChargeEntries()):
   * each split may replay its *own* original rate against its proportional
   * share, and the top-level `settlementConversion` — if present — replays
   * the platform's own original rate against whatever's left after all
   * split debits (`platformDebitMinorUnits` below) rather than the full
   * refund amount. Both `rate`/`provider` here are the *original charge-time*
   * values (see PaymentAggregate.recordSettlementConversion()/recordSplits()) —
   * this method computes the converted amount itself from the correctly
   * proportioned base, the caller doesn't pre-convert.
   */
  static createRefundEntries(params: {
    id: string;
    paymentId: string;
    merchantId: string;
    refundAmount: Money;
    settlementConversion?: {
      currency: string;
      rate: number;
      provider: string;
    };
    /**
     * The *original* charge-time splits and the full original charge
     * amount they were carved out of — needed together, since a partial
     * refund reverses each recipient's share in the same proportion the
     * charge itself split (refundAmount / originalChargeAmount), never a
     * fixed amount. Computed in integer minor units (floor division per
     * split, remainder absorbed by the platform's own debit) rather than
     * floating-point fractions, so a full refund (refundAmount ==
     * originalChargeAmount) reproduces each split's exact original amount
     * with no rounding drift, and a partial refund can never claw back
     * more than `refundAmount` in total regardless of how many splits
     * there are. Each split's own `settlementConversion` (if the original
     * charge converted that recipient's share) is the *original* rate,
     * replayed against this split's proportional debit.
     */
    splits?: {
      merchantId: string;
      amount: Money;
      settlementConversion?: {
        currency: string;
        rate: number;
        provider: string;
      };
    }[];
    originalChargeAmount?: Money;
  }): LedgerOutboxEvent {
    const entries: LedgerEntry[] = [
      {
        accountId: 'PSP_SETTLEMENT_ACCOUNT',
        accountType: 'PSP_SETTLEMENT',
        entryType: 'CREDIT',
        amount: params.refundAmount,
        description: `PSP refund credit for payment ${params.paymentId}`,
      },
    ];

    const pushDebit = (accountId: string, amount: Money, descriptionSuffix: string) => {
      entries.push({
        accountId,
        accountType: 'MERCHANT',
        entryType: 'DEBIT',
        amount,
        description: `${descriptionSuffix} for payment ${params.paymentId}`,
      });
    };

    const pushConvertedDebit = (
      accountId: string,
      debitAmount: Money,
      conversion: { currency: string; rate: number; provider: string },
      descriptionSuffix: string,
    ) => {
      const convertedAmount = debitAmount.convertTo(conversion.currency, conversion.rate, conversion.provider);
      const fxDescription =
        `FX conversion (refund) ${debitAmount.currency.code}->${convertedAmount.currency.code} ` +
        `@ ${conversion.rate} (${conversion.provider}) for payment ${params.paymentId}`;
      entries.push(
        {
          accountId: 'FX_CLEARING_ACCOUNT',
          accountType: 'FX_CLEARING',
          entryType: 'DEBIT',
          amount: debitAmount,
          description: fxDescription,
        },
        {
          accountId: 'FX_CLEARING_ACCOUNT',
          accountType: 'FX_CLEARING',
          entryType: 'CREDIT',
          amount: convertedAmount,
          description: fxDescription,
        },
        {
          accountId,
          accountType: 'MERCHANT',
          entryType: 'DEBIT',
          amount: convertedAmount,
          description: `${descriptionSuffix} (settled in ${convertedAmount.currency.code}) for payment ${params.paymentId}`,
        },
      );
    };

    let platformDebitMinorUnits = params.refundAmount.amountMinorUnits;
    if (params.splits && params.splits.length > 0 && params.originalChargeAmount) {
      const refundMinorUnits = params.refundAmount.amountMinorUnits;
      const chargeMinorUnits = params.originalChargeAmount.amountMinorUnits;
      let connectedTotal = 0n;
      for (const split of params.splits) {
        const debitMinorUnits = (split.amount.amountMinorUnits * refundMinorUnits) / chargeMinorUnits;
        connectedTotal += debitMinorUnits;
        if (debitMinorUnits > 0n) {
          const debitAmount = Money.fromMinorUnits(debitMinorUnits, params.refundAmount.currency.code);
          if (split.settlementConversion) {
            pushConvertedDebit(
              split.merchantId,
              debitAmount,
              split.settlementConversion,
              'Marketplace split refund debit',
            );
          } else {
            pushDebit(split.merchantId, debitAmount, 'Marketplace split refund debit');
          }
        }
      }
      platformDebitMinorUnits = refundMinorUnits - connectedTotal;
    }

    if (platformDebitMinorUnits > 0n) {
      const debitAmount = Money.fromMinorUnits(platformDebitMinorUnits, params.refundAmount.currency.code);
      const descriptionSuffix =
        params.splits && params.splits.length > 0 ? 'Refund debit (after marketplace split reversal)' : 'Refund debit';
      if (params.settlementConversion) {
        pushConvertedDebit(params.merchantId, debitAmount, params.settlementConversion, descriptionSuffix);
      } else {
        pushDebit(params.merchantId, debitAmount, descriptionSuffix);
      }
    }

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.paymentId,
      eventType: 'PAYMENT_REFUNDED',
      entries,
    });
  }

  /**
   * A BNPL order's capture — the point real Klarna actually pays the
   * merchant, independent of whether the end customer ever finishes
   * paying Klarna back in installments (that credit risk belongs solely
   * to Klarna — neither this platform nor the merchant carries it).
   * `BNPL_SETTLEMENT`
   * stands in for `PSP_SETTLEMENT` (money received from Klarna rather
   * than a card network); `providerFee` is Klarna's own merchant fee,
   * booked as a separate line item from this platform's own
   * `platformFee` — see `LedgerEntry.accountType`'s own docblock.
   * Deliberately no splits/FX/reserve-hold parameters, unlike
   * `createChargeEntries()` — out of scope for this pass; see
   * `docs/business-domain/bnpl.md` for that scoping decision.
   */
  static createBnplCaptureEntries(params: {
    id: string;
    bnplOrderId: string;
    merchantId: string;
    amount: Money;
    platformFee: Money;
    providerFee: Money;
  }): LedgerOutboxEvent {
    const netAmount = params.amount.subtract(params.platformFee).subtract(params.providerFee);
    const entries: LedgerEntry[] = [
      {
        accountId: 'BNPL_SETTLEMENT_ACCOUNT',
        accountType: 'BNPL_SETTLEMENT',
        entryType: 'DEBIT',
        amount: params.amount,
        description: `BNPL settlement debit for order ${params.bnplOrderId}`,
      },
      {
        accountId: 'PLATFORM_FEE_ACCOUNT',
        accountType: 'FEE',
        entryType: 'CREDIT',
        amount: params.platformFee,
        description: `Platform fee for BNPL order ${params.bnplOrderId}`,
      },
      {
        accountId: 'KLARNA_FEE_ACCOUNT',
        accountType: 'BNPL_PROVIDER_FEE',
        entryType: 'CREDIT',
        amount: params.providerFee,
        description: `Klarna merchant fee for order ${params.bnplOrderId}`,
      },
      {
        accountId: params.merchantId,
        accountType: 'MERCHANT',
        entryType: 'CREDIT',
        amount: netAmount,
        description: `Net BNPL settlement credit for order ${params.bnplOrderId}`,
      },
    ];

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.bnplOrderId,
      eventType: 'BNPL_CAPTURED',
      entries,
    });
  }

  /**
   * A BNPL refund — real Klarna routes this back through Klarna itself
   * (a merchant-initiated refund call against the Klarna order), never
   * a card-network reversal, since no card network was ever involved in
   * the capture leg either. Deliberately does not claw back a
   * proportional share of `platformFee`/`providerFee` the way a card
   * refund doesn't either — both were already earned/incurred against
   * work already done (the order was placed and captured); only the
   * merchant's own net share is reversed. A known simplification versus
   * `createRefundEntries()`'s splits/FX support — out of scope here,
   * same reasoning as `createBnplCaptureEntries()`'s own docblock.
   */
  static createBnplRefundEntries(params: {
    id: string;
    bnplOrderId: string;
    merchantId: string;
    refundAmount: Money;
  }): LedgerOutboxEvent {
    const entries: LedgerEntry[] = [
      {
        accountId: 'BNPL_SETTLEMENT_ACCOUNT',
        accountType: 'BNPL_SETTLEMENT',
        entryType: 'CREDIT',
        amount: params.refundAmount,
        description: `BNPL settlement credit (refund) for order ${params.bnplOrderId}`,
      },
      {
        accountId: params.merchantId,
        accountType: 'MERCHANT',
        entryType: 'DEBIT',
        amount: params.refundAmount,
        description: `Refund debit for BNPL order ${params.bnplOrderId}`,
      },
    ];

    return LedgerOutboxEvent.create({
      id: params.id,
      paymentId: params.bnplOrderId,
      eventType: 'BNPL_REFUNDED',
      entries,
    });
  }
}
