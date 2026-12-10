import { Money } from '../value-objects/money.vo';

export type DisputeAutoDecision = 'ACCEPT' | 'CONTEST' | 'MANUAL_REVIEW';

/**
 * Dispute Auto-Decision Policy
 * Classifies a new dispute as ACCEPT/CONTEST/MANUAL_REVIEW by amount and
 * reason code, so routine disputes don't all sit at NEEDS_RESPONSE
 * waiting on an operator. A pure domain function — no I/O — computing a
 * recommendation at dispute-creation time (see DisputeService.recordDispute()
 * for where the recommendation is actually acted on).
 *
 * Deliberately simple, illustrative thresholds/tables — not calibrated
 * against real chargeback win-rate data, same posture as
 * RiskTieringService's tiers. A real policy would also weigh the
 * merchant's own dispute history, the card network involved, and
 * jurisdiction-specific evidence requirements.
 */

// Same reasoning as RiskTieringService's reserve tiers: not FX-normalized
// across currencies — a 15-unit threshold means very different things for
// USD vs. JPY vs. KWD. A flat major-unit cutoff, left uncalibrated.
// Overridable at the call site (DisputeService reads
// DISPUTE_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS) rather than read from
// ConfigService here directly — this file is a pure domain module (no
// I/O, no DI), and stays that way on purpose; see this file's own
// docblock and RiskTieringService's matching comment on its thresholds.
export const DEFAULT_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS = 15;

// Multipliers applied to the base auto-accept threshold by the charging
// merchant's current risk tier (see decideAutoDisposition()'s
// merchantRiskTier param) — same "illustrative, overridable, uncalibrated"
// posture as the base threshold above. LOW *lowers* the
// threshold (fewer disputes auto-accepted, more reach the CONTEST check —
// worth contesting more aggressively for a merchant with a strong track
// record); HIGH *raises* it (more small disputes auto-accepted outright
// instead of spending contest effort on a merchant already flagged higher-risk).
export const DEFAULT_LOW_RISK_THRESHOLD_MULTIPLIER = 0.5;
export const DEFAULT_HIGH_RISK_THRESHOLD_MULTIPLIER = 2;

// Reason codes with a reasonably templatable, evidence-based response.
// Deliberately conservative — 'fraudulent' is excluded even though it's
// probably the single most common reason code in practice, since a
// card-not-present fraud claim usually can't be meaningfully contested
// with a generic template; it turns on real evidence (AVS/CVV match,
// 3DS proof, account history) and often on liability-shift rules this
// system doesn't model. Automating a templated response to a fraud claim
// would be more likely to waste the response window than win it — this
// applies regardless of merchant risk tier, so 'fraudulent' never enters
// any tier's contestable set below.
const AUTO_CONTESTABLE_REASONS = new Set(['product_not_received', 'duplicate']);

// Only added to the contestable set for a LOW-risk merchant (see
// decideAutoDisposition()) — a strong track record buys a merchant a
// templated auto-contest on one more reason code than the default set —
// it doesn't change which reasons are ever templatable in principle.
const LOW_RISK_EXTRA_CONTESTABLE_REASONS = new Set(['subscription_canceled']);

const EVIDENCE_TEMPLATES: Record<string, string> = {
  product_not_received:
    'Automated response (dispute policy): shipment/delivery confirmation is on file for this order. ' +
    "Operator: verify tracking before this dispute's response deadline in case a fuller submission is warranted.",
  duplicate:
    'Automated response (dispute policy): transaction records on file show this as a single, non-duplicate charge. ' +
    "Operator: confirm no duplicate settlement occurred before this dispute's response deadline.",
  subscription_canceled:
    'Automated response (dispute policy): billing records on file show this subscription was active and not ' +
    "canceled as of the charge date. Operator: confirm the cancellation policy/timestamp before this dispute's " +
    'response deadline.',
};

// Shown to an operator regardless of what the auto-policy decided —
// 'fraudulent' and 'product_not_received' need completely different proof,
// so a MANUAL_REVIEW dispute shouldn't leave the operator guessing.
const EVIDENCE_GUIDANCE: Record<string, string> = {
  fraudulent:
    'Cardholder disputes authorizing this charge. Strongest evidence: AVS/CVV match results, 3DS ' +
    'authentication proof, prior undisputed transaction history with this cardholder, IP/device ' +
    'fingerprint matching account history.',
  product_not_received:
    'Provide shipment tracking with delivery confirmation, or proof of digital delivery ' +
    '(download/access logs) if this was a digital good.',
  duplicate:
    'Provide the two transaction IDs the cardholder believes are duplicates and show they correspond ' +
    'to distinct orders/charges, or that only one was ever actually settled.',
  subscription_canceled:
    'Provide the cancellation policy the cardholder agreed to and the actual cancellation timestamp ' +
    'versus the charge date.',
};
const DEFAULT_EVIDENCE_GUIDANCE =
  'No specific guidance for this reason code — review the raw dispute details and respond with ' +
  'general evidence (receipts, communication logs, delivery/usage records).';

/**
 * Amount is checked before reason — an economically-cheap dispute isn't
 * worth contesting regardless of why it was filed, the same reasoning a
 * human operator would apply first.
 *
 * `merchantRiskTier` — the charging merchant's current risk tier (see
 * RiskTieringService), passed in by the caller rather than looked up here:
 * this module is deliberately I/O-free/no-DI (see this file's own
 * docblock), so a plain string literal type is used instead of importing
 * RiskTieringService's own `RiskTier` type — that lives in the
 * application layer, and importing it here would point a domain-layer
 * dependency at an application-layer one. `undefined` (merchant not
 * found, or tier lookup skipped) behaves identically to `'MEDIUM'`: the
 * base threshold and default contestable set, unchanged from before this
 * parameter existed.
 */
export function decideAutoDisposition(
  amount: Money,
  reason?: string,
  autoAcceptThresholdMajorUnits: number = DEFAULT_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS,
  merchantRiskTier?: 'LOW' | 'MEDIUM' | 'HIGH',
  lowRiskThresholdMultiplier: number = DEFAULT_LOW_RISK_THRESHOLD_MULTIPLIER,
  highRiskThresholdMultiplier: number = DEFAULT_HIGH_RISK_THRESHOLD_MULTIPLIER,
): DisputeAutoDecision {
  const effectiveThreshold =
    merchantRiskTier === 'LOW'
      ? autoAcceptThresholdMajorUnits * lowRiskThresholdMultiplier
      : merchantRiskTier === 'HIGH'
        ? autoAcceptThresholdMajorUnits * highRiskThresholdMultiplier
        : autoAcceptThresholdMajorUnits;
  if (amount.amount < effectiveThreshold) return 'ACCEPT';

  const contestableReasons =
    merchantRiskTier === 'LOW'
      ? new Set([...AUTO_CONTESTABLE_REASONS, ...LOW_RISK_EXTRA_CONTESTABLE_REASONS])
      : AUTO_CONTESTABLE_REASONS;
  if (reason && contestableReasons.has(reason)) return 'CONTEST';
  return 'MANUAL_REVIEW';
}

/** Only meaningful when decideAutoDisposition() returned 'CONTEST' — every reason in AUTO_CONTESTABLE_REASONS has a template. */
export function autoContestEvidenceFor(reason?: string): string {
  return (
    (reason && EVIDENCE_TEMPLATES[reason]) ||
    'Automated response (dispute policy): evidence submitted per default dispute policy.'
  );
}

export function evidenceGuidanceFor(reason?: string): string {
  return (reason && EVIDENCE_GUIDANCE[reason]) || DEFAULT_EVIDENCE_GUIDANCE;
}

/**
 * Internal normalized reason category — exists because Stripe's `reason`
 * field is already Stripe's *own* normalized taxonomy (confirmed against
 * https://docs.stripe.com/api/disputes/object — `bank_cannot_process`/
 * `check_returned`/`credit_not_processed`/`customer_initiated`/
 * `debit_not_authorized`/`duplicate`/`fraudulent`/`general`/
 * `incorrect_account_details`/`insufficient_funds`/`noncompliant`/
 * `product_not_received`/`product_unacceptable`/`subscription_canceled`/
 * `unrecognized`), while Adyen's `chargebackReasonCode` exposes the raw
 * network code (e.g. Visa's `10.4`) — confirmed these are genuinely
 * different abstraction levels, rather than two dialects of the same thing. This
 * category is what `decidePreArbitrationAction()` below reasons over,
 * instead of either PSP's raw `reason` string directly.
 */
export type DisputeReasonCategory = 'FRAUD' | 'AUTHORIZATION' | 'PROCESSING_ERROR' | 'CONSUMER_DISPUTE' | 'UNKNOWN';

const STRIPE_REASON_CATEGORY: Record<string, DisputeReasonCategory> = {
  fraudulent: 'FRAUD',
  unrecognized: 'FRAUD',
  debit_not_authorized: 'AUTHORIZATION',
  incorrect_account_details: 'AUTHORIZATION',
  insufficient_funds: 'AUTHORIZATION',
  duplicate: 'PROCESSING_ERROR',
  credit_not_processed: 'PROCESSING_ERROR',
  bank_cannot_process: 'PROCESSING_ERROR',
  check_returned: 'PROCESSING_ERROR',
  noncompliant: 'PROCESSING_ERROR',
  product_not_received: 'CONSUMER_DISPUTE',
  product_unacceptable: 'CONSUMER_DISPUTE',
  subscription_canceled: 'CONSUMER_DISPUTE',
  customer_initiated: 'CONSUMER_DISPUTE',
  general: 'UNKNOWN',
};

// Illustrative rather than exhaustive — covers the real, commonly-seen Visa/
// Mastercard codes, same "verified against real sources, expand as real
// codes are seen in production" posture as decline-code-classifier.ts's
// own docblock. Visa's dotted codes are matched by prefix (10.x/11.x/
// 12.x/13.x are the four real top-level categories); Mastercard's
// 4-digit codes are an explicit lookup since they don't share a numeric
// prefix pattern the way Visa's do.
const MASTERCARD_REASON_CATEGORY: Record<string, DisputeReasonCategory> = {
  '4837': 'FRAUD', // No Cardholder Authorization
  '4840': 'FRAUD', // Fraudulent Processing of Transactions
  '4847': 'FRAUD', // Counterfeit Transaction Magnetic Stripe POS Fraud
  '4849': 'PROCESSING_ERROR', // Questionable Merchant Activity
  '4863': 'FRAUD', // Cardholder Does Not Recognize-Potential Fraud
  '4870': 'FRAUD', // Chip Liability Shift
  '4871': 'FRAUD', // Chip/PIN Liability Shift
  '4808': 'AUTHORIZATION', // Authorization-Related Chargeback
  '4812': 'AUTHORIZATION', // Account Number Not on File
  '4834': 'PROCESSING_ERROR', // Duplicate Processing
  '4842': 'PROCESSING_ERROR', // Late Presentment
  '4846': 'PROCESSING_ERROR', // Correct Transaction Currency Code Not Provided
  '4850': 'PROCESSING_ERROR', // Credit Posted as a Purchase
  '4860': 'PROCESSING_ERROR', // Credit/Debit Posted Incorrectly
  '4841': 'CONSUMER_DISPUTE', // Canceled Recurring Transaction
  '4853': 'CONSUMER_DISPUTE', // Cardholder Dispute
  '4855': 'CONSUMER_DISPUTE', // Goods or Services Not Provided
};

/**
 * `pspProvider`/`reason` rather than just `reason` alone — the same raw
 * string means different things depending on which PSP produced it (see
 * this module's own docblock above), so the category function has to
 * know which taxonomy it's reading.
 */
export function categorizeDisputeReason(pspProvider: 'STRIPE' | 'ADYEN', reason?: string): DisputeReasonCategory {
  if (!reason) return 'UNKNOWN';
  if (pspProvider === 'STRIPE') {
    return STRIPE_REASON_CATEGORY[reason] ?? 'UNKNOWN';
  }
  // ADYEN — reason is a raw Visa/Mastercard network code.
  if (/^1[0-3]\./.test(reason)) {
    if (reason.startsWith('10.')) return 'FRAUD';
    if (reason.startsWith('11.')) return 'AUTHORIZATION';
    if (reason.startsWith('12.')) return 'PROCESSING_ERROR';
    return 'CONSUMER_DISPUTE'; // 13.x
  }
  return MASTERCARD_REASON_CATEGORY[reason] ?? 'UNKNOWN';
}

export type PreArbitrationAutoDecision = 'ACCEPT' | 'DECLINE' | 'MANUAL_REVIEW';

/**
 * Whether to auto-accept (concede the loss now, no further cost), auto-
 * decline (escalate to scheme arbitration — commits to a filing fee, so
 * only for cases with a real chance), or leave to an operator. Adyen-only
 * in practice (see `Dispute.openPreArbitration()`'s own docblock), but
 * this function itself is PSP-agnostic — it reasons over the normalized
 * category, independent of Adyen's raw codes.
 *
 * Deliberately conservative on `FRAUD`: the issuer already rejected the
 * merchant's first defense to reach pre-arbitration at all, and a fraud
 * claim rarely gets stronger on a second look — auto-DECLINE (committing
 * to an arbitration fee) is never recommended for `FRAUD`, only
 * ACCEPT-if-cheap or MANUAL_REVIEW otherwise. `PROCESSING_ERROR`/
 * `CONSUMER_DISPUTE` are exactly the categories `AUTO_CONTESTABLE_REASONS`
 * above already treats as template-winnable at the representment stage —
 * same reasoning extends to recommending escalation here.
 */
export function decidePreArbitrationAction(
  amount: Money,
  category: DisputeReasonCategory,
  autoAcceptThresholdMajorUnits: number = DEFAULT_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS,
): PreArbitrationAutoDecision {
  if (amount.amount < autoAcceptThresholdMajorUnits) return 'ACCEPT';
  if (category === 'FRAUD') return 'MANUAL_REVIEW';
  if (category === 'PROCESSING_ERROR' || category === 'CONSUMER_DISPUTE') return 'DECLINE';
  return 'MANUAL_REVIEW';
}
