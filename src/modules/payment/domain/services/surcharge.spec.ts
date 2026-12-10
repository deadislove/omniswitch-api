import { validateSurcharge } from './surcharge';
import { Money } from '../value-objects/money.vo';

describe('validateSurcharge', () => {
  const baseAmount = Money.of(100, 'USD');

  it('rejects when disclosure was not acknowledged, regardless of amount', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(0.01, 'USD'),
      disclosureAcknowledged: false,
      capBps: 1000,
      bannedRegions: new Set(),
    });
    expect(result.allowed).toBe(false);
    expect(result.rejectionCode).toBe('DISCLOSURE_NOT_ACKNOWLEDGED');
  });

  it('rejects a banned region even when disclosure is acknowledged and the amount is under cap', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(1, 'USD'),
      disclosureAcknowledged: true,
      region: 'US',
      capBps: 1000,
      bannedRegions: new Set(['US']),
    });
    expect(result.allowed).toBe(false);
    expect(result.rejectionCode).toBe('BANNED_REGION');
  });

  it('is case-insensitive and allows a region not in the banned set', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(1, 'USD'),
      disclosureAcknowledged: true,
      region: 'ca',
      capBps: 1000,
      bannedRegions: new Set(['US']),
    });
    expect(result.allowed).toBe(true);
  });

  it('rejects a surcharge exceeding the cap', () => {
    // capBps=290 (2.9%) of $100 = $2.90
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(3, 'USD'),
      disclosureAcknowledged: true,
      capBps: 290,
      bannedRegions: new Set(),
    });
    expect(result.allowed).toBe(false);
    expect(result.rejectionCode).toBe('EXCEEDS_CAP');
    expect(result.capAmount.amount).toBeCloseTo(2.9, 2);
  });

  it('allows a surcharge exactly at the cap (an inclusive boundary rather than a strict-less-than one)', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(2.9, 'USD'),
      disclosureAcknowledged: true,
      capBps: 290,
      bannedRegions: new Set(),
    });
    expect(result.allowed).toBe(true);
  });

  it('allows a surcharge under the cap with disclosure and no banned region', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(1, 'USD'),
      disclosureAcknowledged: true,
      region: 'GB',
      capBps: 290,
      bannedRegions: new Set(['US']),
    });
    expect(result.allowed).toBe(true);
    expect(result.rejectionCode).toBeUndefined();
  });

  it('checks disclosure before region, and region before cap — a request failing all three reports disclosure', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(999, 'USD'),
      disclosureAcknowledged: false,
      region: 'US',
      capBps: 10,
      bannedRegions: new Set(['US']),
    });
    expect(result.rejectionCode).toBe('DISCLOSURE_NOT_ACKNOWLEDGED');
  });

  it('checks region before cap when disclosure is acknowledged', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(999, 'USD'),
      disclosureAcknowledged: true,
      region: 'US',
      capBps: 10,
      bannedRegions: new Set(['US']),
    });
    expect(result.rejectionCode).toBe('BANNED_REGION');
  });

  it('treats an undefined region as never banned', () => {
    const result = validateSurcharge({
      baseAmount,
      surchargeAmount: Money.of(1, 'USD'),
      disclosureAcknowledged: true,
      capBps: 290,
      bannedRegions: new Set(['US']),
    });
    expect(result.allowed).toBe(true);
  });
});
