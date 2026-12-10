import { evaluateCompellingEvidence3Eligibility, DisputeEvidence } from './dispute-evidence';

const DISPUTED_DATE = new Date('2026-11-01T00:00:00Z');
const daysBefore = (days: number) => new Date(DISPUTED_DATE.getTime() - days * 24 * 60 * 60 * 1000);

function validEvidence(): DisputeEvidence {
  return {
    priorUndisputedPaymentIds: ['p1', 'p2'],
    matchedCriteria: [
      { type: 'DEVICE_FINGERPRINT', value: 'fp_1' },
      { type: 'IP', value: '1.2.3.4' },
    ],
    transactionDates: [daysBefore(150), daysBefore(200)],
  };
}

describe('evaluateCompellingEvidence3Eligibility', () => {
  it('is eligible when all criteria are met', () => {
    const result = evaluateCompellingEvidence3Eligibility(validEvidence(), DISPUTED_DATE);
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('is not eligible with fewer than 2 prior transactions', () => {
    const evidence = { ...validEvidence(), priorUndisputedPaymentIds: ['p1'] };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes('prior undisputed transactions'))).toBe(true);
  });

  it('is not eligible with fewer than 2 matched criteria', () => {
    const evidence = { ...validEvidence(), matchedCriteria: [{ type: 'IP' as const, value: '1.2.3.4' }] };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes('matched criteria'))).toBe(true);
  });

  it('is not eligible when no matched criterion is an account/device identifier', () => {
    const evidence = {
      ...validEvidence(),
      matchedCriteria: [
        { type: 'IP' as const, value: '1.2.3.4' },
        { type: 'SHIPPING_ADDRESS' as const, value: '123 Main St' },
      ],
    };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes('ACCOUNT_ID or DEVICE_FINGERPRINT'))).toBe(true);
  });

  it('is not eligible when a prior transaction is too recent (< 120 days)', () => {
    const evidence = { ...validEvidence(), transactionDates: [daysBefore(50), daysBefore(200)] };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes('#1'))).toBe(true);
  });

  it('is not eligible when a prior transaction is too old (> 365 days)', () => {
    const evidence = { ...validEvidence(), transactionDates: [daysBefore(150), daysBefore(400)] };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes('#2'))).toBe(true);
  });

  it('reports every failed check at once, beyond just the first', () => {
    const evidence: DisputeEvidence = {
      priorUndisputedPaymentIds: ['p1'],
      matchedCriteria: [{ type: 'IP', value: '1.2.3.4' }],
      transactionDates: [daysBefore(50)],
    };
    const result = evaluateCompellingEvidence3Eligibility(evidence, DISPUTED_DATE);
    expect(result.eligible).toBe(false);
    expect(result.reasons.length).toBeGreaterThanOrEqual(3);
  });
});
