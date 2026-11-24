import { LedgerOutboxEvent } from './ledger-outbox.aggregate';
import { Money } from '../value-objects/money.vo';

describe('LedgerOutboxEvent.createChargeEntries — surcharge booking', () => {
  const baseParams = {
    id: 'outbox_1',
    paymentId: 'pay_1',
    merchantId: 'merchant_1',
    amount: Money.of(100, 'USD'),
    platformFee: Money.of(1.5, 'USD'),
  };

  it('with no surcharge, PSP_SETTLEMENT debit equals the base amount (unchanged behavior)', () => {
    const event = LedgerOutboxEvent.createChargeEntries(baseParams);
    const settlementEntry = event.entries.find((e) => e.accountType === 'PSP_SETTLEMENT')!;
    expect(settlementEntry.amount.amount).toBe(100);
    expect(event.entries.some((e) => e.description.startsWith('Surcharge'))).toBe(false);
  });

  it('inflates PSP_SETTLEMENT debit by the surcharge and books a separate MERCHANT credit for it', () => {
    const event = LedgerOutboxEvent.createChargeEntries({
      ...baseParams,
      surcharge: Money.of(2.99, 'USD'),
    });
    const settlementEntry = event.entries.find((e) => e.accountType === 'PSP_SETTLEMENT')!;
    expect(settlementEntry.amount.amount).toBeCloseTo(102.99, 2);

    const surchargeEntry = event.entries.find((e) => e.description.startsWith('Surcharge'))!;
    expect(surchargeEntry.accountType).toBe('MERCHANT');
    expect(surchargeEntry.entryType).toBe('CREDIT');
    expect(surchargeEntry.accountId).toBe('merchant_1');
    expect(surchargeEntry.amount.amount).toBeCloseTo(2.99, 2);
  });

  it('never reduces the surcharge by platformFee — platformFee stays computed off the base amount only', () => {
    const event = LedgerOutboxEvent.createChargeEntries({
      ...baseParams,
      surcharge: Money.of(2.99, 'USD'),
    });
    const feeEntry = event.entries.find((e) => e.accountType === 'FEE')!;
    expect(feeEntry.amount.amount).toBe(1.5);
  });

  it('is excluded from a reserve hold — the surcharge credit is booked in full regardless of reserveBps', () => {
    const event = LedgerOutboxEvent.createChargeEntries({
      ...baseParams,
      surcharge: Money.of(2.99, 'USD'),
      reserveHold: { amount: Money.of(9.85, 'USD') },
    });
    const surchargeEntry = event.entries.find((e) => e.description.startsWith('Surcharge'))!;
    expect(surchargeEntry.amount.amount).toBeCloseTo(2.99, 2);
    const reserveEntry = event.entries.find((e) => e.accountType === 'RESERVE')!;
    expect(reserveEntry.amount.amount).toBe(9.85);
  });

  it('is excluded from marketplace splits — it is never divided across split recipients', () => {
    const event = LedgerOutboxEvent.createChargeEntries({
      ...baseParams,
      surcharge: Money.of(2.99, 'USD'),
      splits: [{ merchantId: 'connected_merchant', amount: Money.of(50, 'USD') }],
    });
    const splitEntry = event.entries.find((e) => e.accountId === 'connected_merchant')!;
    expect(splitEntry.amount.amount).toBe(50);
    const surchargeEntry = event.entries.find((e) => e.description.startsWith('Surcharge'))!;
    expect(surchargeEntry.accountId).toBe('merchant_1');
    expect(surchargeEntry.amount.amount).toBeCloseTo(2.99, 2);
  });

  it('still balances double-entry bookkeeping with a surcharge present (construction would throw otherwise)', () => {
    expect(() =>
      LedgerOutboxEvent.createChargeEntries({
        ...baseParams,
        surcharge: Money.of(2.99, 'USD'),
        reserveHold: { amount: Money.of(9.85, 'USD') },
        splits: [{ merchantId: 'connected_merchant', amount: Money.of(50, 'USD') }],
      }),
    ).not.toThrow();
  });

  it('omits the surcharge entry entirely for a zero-amount surcharge', () => {
    const event = LedgerOutboxEvent.createChargeEntries({
      ...baseParams,
      surcharge: Money.zero('USD'),
    });
    expect(event.entries.some((e) => e.description.startsWith('Surcharge'))).toBe(false);
    const settlementEntry = event.entries.find((e) => e.accountType === 'PSP_SETTLEMENT')!;
    expect(settlementEntry.amount.amount).toBe(100);
  });
});
