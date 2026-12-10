import { PaymentAggregate } from './payment.aggregate';
import { PaymentStatus } from '../value-objects/payment-status.vo';
import { Money } from '../value-objects/money.vo';
import { BinInfo, CardBrand, CardType } from '../value-objects/bin-info.vo';

/**
 * PaymentAggregate.declineCategory generalizes
 * Subscription's per-PSP hard-decline classification (see
 * decline-code-classifier.ts) to one-off charges. Covers the specific
 * bug class markFailed()'s pspProvider param was added to prevent: a
 * charge that falls back to a second PSP must be classified against
 * *that* PSP's decline vocabulary, instead of whichever provider first
 * attempted it (see PaymentCheckoutSaga's own comment at its
 * compensate_markFailed() call site for the fallback scenario this
 * covers).
 */
describe('PaymentAggregate.declineCategory', () => {
  const buildPending = () =>
    PaymentAggregate.reconstitute({
      id: 'pay_decline_test',
      amount: Money.of(20, 'USD'),
      status: PaymentStatus.PENDING,
      idempotencyKey: 'idem_decline_test',
      metadata: { merchantId: 'merchant_test' },
    });

  it('is RETRYABLE before any failure is recorded', () => {
    const payment = buildPending();
    expect(payment.declineCategory).toBe('RETRYABLE');
  });

  it('classifies a hard-decline code against the pspProvider passed to markFailed()', () => {
    const payment = buildPending();
    payment.markFailed('card stolen', 'stolen_card', 'STRIPE');
    expect(payment.declineCategory).toBe('HARD_DECLINE');
    expect(payment.pspProvider).toBe('STRIPE');
  });

  it('a retryable code under the same provider stays RETRYABLE', () => {
    const payment = buildPending();
    payment.markFailed('insufficient funds', 'insufficient_funds', 'STRIPE');
    expect(payment.declineCategory).toBe('RETRYABLE');
  });

  it('classifies against the provider that actually produced the failure, independent of whichever provider first attempted the charge', () => {
    const payment = PaymentAggregate.reconstitute({
      id: 'pay_decline_fallback',
      amount: Money.of(20, 'USD'),
      status: PaymentStatus.PROCESSING,
      idempotencyKey: 'idem_decline_fallback',
      metadata: { merchantId: 'merchant_test' },
      pspProvider: 'STRIPE', // set by startProcessing() at the first attempt
    });
    // Fallback attempt actually declined on ADYEN with an ADYEN-vocabulary
    // code ('25' = Restricted Card) — markFailed() must override
    // _pspProvider to ADYEN rather than classify '25' against Stripe's table
    // (where it would wrongly come back RETRYABLE).
    payment.markFailed('PSP declined', '25', 'ADYEN');
    expect(payment.pspProvider).toBe('ADYEN');
    expect(payment.declineCategory).toBe('HARD_DECLINE');
  });

  it('omitting pspProvider on markFailed() leaves the existing pspProvider untouched', () => {
    const payment = PaymentAggregate.reconstitute({
      id: 'pay_decline_no_override',
      amount: Money.of(20, 'USD'),
      status: PaymentStatus.PROCESSING,
      idempotencyKey: 'idem_decline_no_override',
      metadata: { merchantId: 'merchant_test' },
      pspProvider: 'STRIPE',
    });
    payment.markFailed('card stolen', 'stolen_card');
    expect(payment.pspProvider).toBe('STRIPE');
    expect(payment.declineCategory).toBe('HARD_DECLINE');
  });
});

/**
 * durbinDebitCnpInScope is a visibility/audit marker only — see the
 * aggregate's own docblock on the field. It must never drive a routing
 * decision; this suite only proves the derivation itself (US + DEBIT at
 * creation time) is correct — whether anything downstream reacts to it
 * is out of scope here.
 */
describe('PaymentAggregate.durbinDebitCnpInScope', () => {
  const buildBinInfo = (country: string, cardType: CardType) =>
    new BinInfo({ bin: '42424242', country, cardBrand: CardBrand.VISA, cardType });

  it('is true for a US debit card', () => {
    const payment = PaymentAggregate.create({
      id: 'pay_durbin_us_debit',
      amount: Money.of(20, 'USD'),
      idempotencyKey: 'idem_durbin_us_debit',
      metadata: { merchantId: 'merchant_test' },
      binInfo: buildBinInfo('US', CardType.DEBIT),
    });
    expect(payment.durbinDebitCnpInScope).toBe(true);
  });

  it('is false for a US credit card', () => {
    const payment = PaymentAggregate.create({
      id: 'pay_durbin_us_credit',
      amount: Money.of(20, 'USD'),
      idempotencyKey: 'idem_durbin_us_credit',
      metadata: { merchantId: 'merchant_test' },
      binInfo: buildBinInfo('US', CardType.CREDIT),
    });
    expect(payment.durbinDebitCnpInScope).toBe(false);
  });

  it('is false for a non-US debit card', () => {
    const payment = PaymentAggregate.create({
      id: 'pay_durbin_non_us_debit',
      amount: Money.of(20, 'USD'),
      idempotencyKey: 'idem_durbin_non_us_debit',
      metadata: { merchantId: 'merchant_test' },
      binInfo: buildBinInfo('GB', CardType.DEBIT),
    });
    expect(payment.durbinDebitCnpInScope).toBe(false);
  });

  it('is undefined when no binInfo is available (e.g. a subscription renewal)', () => {
    const payment = PaymentAggregate.create({
      id: 'pay_durbin_no_bininfo',
      amount: Money.of(20, 'USD'),
      idempotencyKey: 'idem_durbin_no_bininfo',
      metadata: { merchantId: 'merchant_test' },
    });
    expect(payment.durbinDebitCnpInScope).toBeUndefined();
  });

  it('round-trips through reconstitute() unchanged', () => {
    const payment = PaymentAggregate.reconstitute({
      id: 'pay_durbin_reconstitute',
      amount: Money.of(20, 'USD'),
      status: PaymentStatus.SUCCEEDED,
      idempotencyKey: 'idem_durbin_reconstitute',
      metadata: { merchantId: 'merchant_test' },
      durbinDebitCnpInScope: true,
    });
    expect(payment.durbinDebitCnpInScope).toBe(true);
  });
});
