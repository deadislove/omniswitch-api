import { Dispute } from './dispute.aggregate';
import { Money } from '../value-objects/money.vo';

function createDispute(overrides: Partial<{ pspProvider: 'STRIPE' | 'ADYEN' }> = {}) {
  return Dispute.create({
    id: 'dispute_1',
    paymentId: 'payment_1',
    merchantId: 'merchant_1',
    pspProvider: overrides.pspProvider ?? 'ADYEN',
    pspDisputeId: 'psp_dispute_1',
    amount: Money.of(100, 'USD'),
    reason: 'fraudulent',
  });
}

describe('Dispute', () => {
  describe('openPreArbitration', () => {
    it('transitions UNDER_REVIEW -> PRE_ARBITRATION for an ADYEN dispute', () => {
      const dispute = createDispute({ pspProvider: 'ADYEN' });
      dispute.submitEvidence('defense evidence');
      dispute.openPreArbitration();
      expect(dispute.status).toBe('PRE_ARBITRATION');
    });

    it('throws for a STRIPE dispute — Stripe never exposes this stage', () => {
      const dispute = createDispute({ pspProvider: 'STRIPE' });
      dispute.submitEvidence('defense evidence');
      expect(() => dispute.openPreArbitration()).toThrow(/only valid for ADYEN/);
    });

    it('throws when not in UNDER_REVIEW', () => {
      const dispute = createDispute({ pspProvider: 'ADYEN' });
      expect(() => dispute.openPreArbitration()).toThrow(/Cannot open pre-arbitration/);
    });
  });

  describe('decidePreArbitration', () => {
    function disputeInPreArbitration() {
      const dispute = createDispute({ pspProvider: 'ADYEN' });
      dispute.submitEvidence('defense evidence');
      dispute.openPreArbitration();
      return dispute;
    }

    it('ACCEPT resolves immediately to LOST', () => {
      const dispute = disputeInPreArbitration();
      dispute.decidePreArbitration('ACCEPT');
      expect(dispute.status).toBe('LOST');
    });

    it('DECLINE escalates to ARBITRATION rather than reaching a final state', () => {
      const dispute = disputeInPreArbitration();
      dispute.decidePreArbitration('DECLINE');
      expect(dispute.status).toBe('ARBITRATION');
    });

    it('throws when not in PRE_ARBITRATION', () => {
      const dispute = createDispute({ pspProvider: 'ADYEN' });
      expect(() => dispute.decidePreArbitration('ACCEPT')).toThrow(/Cannot decide pre-arbitration/);
    });
  });

  describe('resolve() after escalation', () => {
    it('still resolves WON/LOST from ARBITRATION once the scheme rules', () => {
      const dispute = createDispute({ pspProvider: 'ADYEN' });
      dispute.submitEvidence('defense evidence');
      dispute.openPreArbitration();
      dispute.decidePreArbitration('DECLINE');
      expect(dispute.status).toBe('ARBITRATION');
      dispute.resolve('WON');
      expect(dispute.status).toBe('WON');
    });
  });

  describe('submitStructuredEvidence', () => {
    it('transitions NEEDS_RESPONSE -> UNDER_REVIEW and stores the structured evidence', () => {
      const dispute = createDispute();
      const evidence = {
        priorUndisputedPaymentIds: ['p1', 'p2'],
        matchedCriteria: [{ type: 'DEVICE_FINGERPRINT' as const, value: 'fp_1' }],
        transactionDates: [new Date()],
      };
      dispute.submitStructuredEvidence(evidence);
      expect(dispute.status).toBe('UNDER_REVIEW');
      expect(dispute.structuredEvidence).toEqual(evidence);
    });

    it('throws when not in NEEDS_RESPONSE', () => {
      const dispute = createDispute();
      dispute.submitEvidence('free text');
      expect(() =>
        dispute.submitStructuredEvidence({ priorUndisputedPaymentIds: [], matchedCriteria: [], transactionDates: [] }),
      ).toThrow(/Cannot submit evidence/);
    });
  });

  describe('recordEnhancedEligibilityTypes', () => {
    it('records once and ignores a later call', () => {
      const dispute = createDispute({ pspProvider: 'STRIPE' });
      dispute.recordEnhancedEligibilityTypes(['visa_compelling_evidence_3']);
      dispute.recordEnhancedEligibilityTypes(['mastercard_compliance']);
      expect(dispute.enhancedEligibilityTypes).toEqual(['visa_compelling_evidence_3']);
    });
  });
});
