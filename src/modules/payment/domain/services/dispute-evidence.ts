/**
 * Structured Dispute Evidence (Compelling Evidence 3.0-shaped)
 * Visa's Compelling Evidence 3.0 (CE3.0) rule for card-not-present fraud
 * disputes — the single highest-value evidence category this platform can
 * assemble automatically, since it's answerable from this platform's own
 * transaction history rather than needing anything from the merchant.
 * `DisputeEntity.evidence` (free text) stays as the fallback path for every
 * other reason code; this is additive rather than a replacement — see
 * `Dispute.submitStructuredEvidence()`'s own docblock.
 *
 * Eligibility criteria below (2026-11-11, cross-checked against multiple
 * payment-industry chargeback-management sources — consistent across
 * sources, but not Visa's own Core Rules/operating regulations text
 * directly, which isn't freely public; worth a second check through a
 * Visa-member channel before this is relied on for a real submission):
 * - At least 2 prior transactions from the same cardholder, none of them
 *   themselves disputed/charged back/refunded for fraud.
 * - Those prior transactions fall 120-365 days before the disputed one —
 *   not "any time before," a specific window.
 * - At least 2 data points match between the prior and disputed
 *   transactions, AND at least one of those matches must be an
 *   account/device-level identifier (not just order-level coincidences
 *   like, say, a shared shipping city) — see `MatchCriterionType`.
 *
 * For a Stripe-routed dispute, this platform doesn't re-derive eligibility
 * at all — `Dispute.enhancedEligibilityTypes` (Stripe's own
 * `enhanced_eligibility_types` field) already tells us. This function is
 * for the Adyen path, which has no equivalent field, and as a sanity check
 * on manually-assembled evidence regardless of PSP.
 */

export type MatchCriterionType = 'ACCOUNT_ID' | 'DEVICE_FINGERPRINT' | 'IP' | 'SHIPPING_ADDRESS' | 'EMAIL' | 'PHONE';

export interface MatchedCriterion {
  type: MatchCriterionType;
  /** The actual matching value (e.g. the device fingerprint ID itself) — kept for audit; this function doesn't re-validate it (the caller already matched it against transaction history before constructing this). */
  value: string;
}

export interface DisputeEvidence {
  /** At least 2 required for CE3.0 — see this module's own docblock. Caller's responsibility to have already excluded any payment that was itself disputed/charged back/refunded for fraud before including its id here. */
  priorUndisputedPaymentIds: string[];
  /** At least 2 required, at least one of type ACCOUNT_ID or DEVICE_FINGERPRINT — see evaluateCompellingEvidence3Eligibility(). */
  matchedCriteria: MatchedCriterion[];
  /** One date per entry in priorUndisputedPaymentIds, same order — each must fall 120-365 days before the disputed transaction. */
  transactionDates: Date[];
  /** Stripe's own eligibility signal, copied from Dispute.enhancedEligibilityTypes at evidence-assembly time for convenience — undefined for Adyen. Not used by evaluateCompellingEvidence3Eligibility() itself (that function derives eligibility structurally); this is for a caller that wants "what did Stripe say" without a second lookup. */
  stripeEligibilityFlag?: boolean;
  /** Supplementary evidence this platform already guides operators toward via dispute-policy.ts's EVIDENCE_GUIDANCE — structured here instead of free text. */
  deliveryProof?: string;
  deviceIpMatch?: string;
  /** Narrative fallback for anything the structured fields above don't capture — same role as the old plain-text evidence field, scoped down to "extra context" now that the structured fields carry the load. */
  freeText?: string;
}

const MIN_PRIOR_TRANSACTIONS = 2;
const MIN_MATCHED_CRITERIA = 2;
const MIN_PRIOR_TRANSACTION_AGE_DAYS = 120;
const MAX_PRIOR_TRANSACTION_AGE_DAYS = 365;
const ACCOUNT_OR_DEVICE_TYPES: ReadonlySet<MatchCriterionType> = new Set(['ACCOUNT_ID', 'DEVICE_FINGERPRINT']);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface CompellingEvidence3Result {
  eligible: boolean;
  /** Empty when eligible — populated with every failed check when not, beyond just the first one, so an operator fixing the evidence package sees the whole list in one pass rather than fixing one issue and failing on the next. */
  reasons: string[];
}

/**
 * @param disputedTransactionDate The charge date of the *disputed* payment — the anchor the 120-365 day window is measured against, not `new Date()`/today.
 */
export function evaluateCompellingEvidence3Eligibility(
  evidence: DisputeEvidence,
  disputedTransactionDate: Date,
): CompellingEvidence3Result {
  const reasons: string[] = [];

  if (evidence.priorUndisputedPaymentIds.length < MIN_PRIOR_TRANSACTIONS) {
    reasons.push(
      `Needs at least ${MIN_PRIOR_TRANSACTIONS} prior undisputed transactions, got ${evidence.priorUndisputedPaymentIds.length}.`,
    );
  }

  if (evidence.matchedCriteria.length < MIN_MATCHED_CRITERIA) {
    reasons.push(`Needs at least ${MIN_MATCHED_CRITERIA} matched criteria, got ${evidence.matchedCriteria.length}.`);
  }
  if (!evidence.matchedCriteria.some((c) => ACCOUNT_OR_DEVICE_TYPES.has(c.type))) {
    reasons.push(
      `At least one matched criterion must be ACCOUNT_ID or DEVICE_FINGERPRINT — order-level-only matches (IP/shipping address/email/phone alone) don't qualify.`,
    );
  }

  evidence.transactionDates.forEach((date, i) => {
    const ageDays = (disputedTransactionDate.getTime() - date.getTime()) / MS_PER_DAY;
    if (ageDays < MIN_PRIOR_TRANSACTION_AGE_DAYS || ageDays > MAX_PRIOR_TRANSACTION_AGE_DAYS) {
      reasons.push(
        `Prior transaction #${i + 1} is ${Math.round(ageDays)} days before the disputed transaction — must be between ${MIN_PRIOR_TRANSACTION_AGE_DAYS} and ${MAX_PRIOR_TRANSACTION_AGE_DAYS} days.`,
      );
    }
  });

  return { eligible: reasons.length === 0, reasons };
}
