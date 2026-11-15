import { categorizeDisputeReason, decidePreArbitrationAction } from './dispute-policy';
import { Money } from '../value-objects/money.vo';

describe('categorizeDisputeReason', () => {
  it('categorizes known Stripe reasons', () => {
    expect(categorizeDisputeReason('STRIPE', 'fraudulent')).toBe('FRAUD');
    expect(categorizeDisputeReason('STRIPE', 'debit_not_authorized')).toBe('AUTHORIZATION');
    expect(categorizeDisputeReason('STRIPE', 'duplicate')).toBe('PROCESSING_ERROR');
    expect(categorizeDisputeReason('STRIPE', 'product_not_received')).toBe('CONSUMER_DISPUTE');
  });

  it('returns UNKNOWN for an unrecognized Stripe reason or no reason', () => {
    expect(categorizeDisputeReason('STRIPE', 'something_new')).toBe('UNKNOWN');
    expect(categorizeDisputeReason('STRIPE', undefined)).toBe('UNKNOWN');
  });

  it('categorizes Adyen Visa dotted codes by prefix', () => {
    expect(categorizeDisputeReason('ADYEN', '10.4')).toBe('FRAUD');
    expect(categorizeDisputeReason('ADYEN', '11.2')).toBe('AUTHORIZATION');
    expect(categorizeDisputeReason('ADYEN', '12.6')).toBe('PROCESSING_ERROR');
    expect(categorizeDisputeReason('ADYEN', '13.1')).toBe('CONSUMER_DISPUTE');
  });

  it('categorizes known Adyen Mastercard codes by lookup', () => {
    expect(categorizeDisputeReason('ADYEN', '4837')).toBe('FRAUD');
    expect(categorizeDisputeReason('ADYEN', '4853')).toBe('CONSUMER_DISPUTE');
  });

  it('returns UNKNOWN for an unrecognized Adyen code', () => {
    expect(categorizeDisputeReason('ADYEN', '9999')).toBe('UNKNOWN');
  });
});

describe('decidePreArbitrationAction', () => {
  it('auto-accepts below the threshold regardless of category', () => {
    expect(decidePreArbitrationAction(Money.of(5, 'USD'), 'FRAUD')).toBe('ACCEPT');
    expect(decidePreArbitrationAction(Money.of(5, 'USD'), 'CONSUMER_DISPUTE')).toBe('ACCEPT');
  });

  it('never auto-declines FRAUD above the threshold — leaves it to an operator', () => {
    expect(decidePreArbitrationAction(Money.of(100, 'USD'), 'FRAUD')).toBe('MANUAL_REVIEW');
  });

  it('auto-declines (escalates) PROCESSING_ERROR/CONSUMER_DISPUTE above the threshold', () => {
    expect(decidePreArbitrationAction(Money.of(100, 'USD'), 'PROCESSING_ERROR')).toBe('DECLINE');
    expect(decidePreArbitrationAction(Money.of(100, 'USD'), 'CONSUMER_DISPUTE')).toBe('DECLINE');
  });

  it('leaves AUTHORIZATION/UNKNOWN above the threshold to an operator', () => {
    expect(decidePreArbitrationAction(Money.of(100, 'USD'), 'AUTHORIZATION')).toBe('MANUAL_REVIEW');
    expect(decidePreArbitrationAction(Money.of(100, 'USD'), 'UNKNOWN')).toBe('MANUAL_REVIEW');
  });
});
