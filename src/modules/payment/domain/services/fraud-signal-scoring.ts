/**
 * Fraud Signal Scoring (Domain Service)
 * Combines velocity counts (how many times a device/IP/merchant has been
 * seen in recent windows) and a device-fingerprint risk signal into a single
 * additive contribution for `PaymentAggregate.calculateRiskScore()` — see
 * that method's docblock for why this is fed in as a pre-computed
 * contribution rather than this service reaching into any port itself
 * (callers resolve `VelocityCounts`/`DeviceFingerprintSignal` via
 * `FraudSignalResolverService` *before* the PSP is ever called, then pass
 * the result here and into the aggregate).
 *
 * Rule-based rather than ML — consistent with this codebase's existing
 * posture on risk signals it doesn't have network-scale data to train a
 * model against (fraud/risk scoring generally, across this codebase, is
 * structurally limited by the absence of real network-scale transaction
 * volume — a gap no single function here can close on its own). Thresholds
 * below are initial, documented guesses that still await calibration against
 * real data —
 * same caveat `threshold-calibration.md` already applies to the dispute/
 * risk-tier thresholds; this one still needs its own calibration pass once
 * real traffic exists.
 *
 * Short windows are weighted higher than long ones for the same dimension —
 * a burst of attempts in 5 minutes is the actual signature of card-testing/
 * bot attacks; the same count spread over 24 hours is far more likely to be
 * a legitimate repeat customer. IP velocity is weighted lower than device
 * velocity at every window — a shared corporate/NAT IP can legitimately
 * produce many unrelated charges; a single device fingerprint can't.
 * Zero external dependencies — pure domain logic, same posture as
 * `SmartRoutingStrategy`/`evaluateScaExemption()`.
 */

export interface VelocityWindowCounts {
  /** Count of charges from this key in the last 5 minutes. */
  fiveMin: number;
  /** Count of charges from this key in the last 1 hour. */
  oneHour: number;
  /** Count of charges from this key in the last 24 hours. */
  twentyFourHour: number;
}

export interface VelocitySignals {
  /** Keyed on `deviceFingerprintId` — deliberately not merchant-scoped: the point is cross-merchant correlation (the same device hitting merchant A then merchant B), the exact pattern a per-merchant-only signal can't see. */
  device?: VelocityWindowCounts;
  /** Keyed on a hashed client IP — also deliberately not merchant-scoped. */
  ip?: VelocityWindowCounts;
  /** Keyed on `merchantId` — deliberately IS merchant-scoped (a different question: "is this one merchant being hit unusually hard," not cross-merchant correlation). */
  merchant?: VelocityWindowCounts;
}

/** `DeviceFingerprintPort.resolve()`'s result — see that port's own docblock. */
export interface DeviceFingerprintSignal {
  /** 0-100. */
  riskScore: number;
  flags: string[];
}

export interface FraudSignalInput {
  velocity?: VelocitySignals;
  device?: DeviceFingerprintSignal;
}

export interface FraudSignalAssessment {
  /** Additive contribution for `PaymentAggregate.calculateRiskScore()` — 0 when no signal was available, so an existing caller that supplies neither `velocity` nor `device` sees no change in behavior. */
  scoreContribution: number;
  /** Which specific rules fired — recorded on the payment independently of the blended score, so an auditor can see *why*, beyond just the final number. */
  flags: string[];
}

export interface FraudSignalThresholds {
  deviceVelocityThresholds: Partial<VelocityWindowCounts>;
  deviceVelocityWeights: Partial<Record<keyof VelocityWindowCounts, number>>;
  ipVelocityThresholds: Partial<VelocityWindowCounts>;
  ipVelocityWeights: Partial<Record<keyof VelocityWindowCounts, number>>;
  merchantVelocityThreshold: Partial<VelocityWindowCounts>;
  merchantVelocityWeight: Partial<Record<keyof VelocityWindowCounts, number>>;
  /** Device-fingerprint-signal risk score contributes at this fraction of its own 0-100 scale. */
  deviceSignalWeightFactor: number;
}

/**
 * All six numbers below are documented initial guesses — see this file's
 * own docblock — overridable per-deployment via `FraudSignalResolverService`
 * reading `FRAUD_IP_VELOCITY_*`/`FRAUD_DEVICE_VELOCITY_*`/
 * `FRAUD_MERCHANT_VELOCITY_*` env vars, same idiom
 * `RiskTieringService`'s `RISK_TIER_HIGH_THRESHOLD`/`RISK_TIER_MEDIUM_THRESHOLD`
 * already uses, without a code change.
 *
 * IP thresholds in particular are set deliberately high relative to device
 * thresholds, beyond just the per-window weighting described above: a
 * shared IP (NAT, corporate network, or — concretely, how this was actually
 * found — this project's own e2e suite, where every request shares one
 * loopback IP across hundreds of unrelated test charges within the same
 * 5-minute window) legitimately produces far more same-IP charge attempts
 * than any single device ever would. A first pass at these defaults used
 * the same order of magnitude as the device thresholds and immediately
 * false-positived on exactly that real traffic pattern in this repo's own
 * e2e run — caught by e2e rather than by the unit tests for the pure scoring
 * function above, which mock velocity counts directly and have no way to
 * exercise what real concurrent traffic actually produces.
 */
export const DEFAULT_FRAUD_SIGNAL_THRESHOLDS: FraudSignalThresholds = {
  deviceVelocityThresholds: { fiveMin: 5, oneHour: 15, twentyFourHour: 50 },
  deviceVelocityWeights: { fiveMin: 25, oneHour: 15, twentyFourHour: 10 },
  ipVelocityThresholds: { fiveMin: 200, oneHour: 500, twentyFourHour: 2000 },
  ipVelocityWeights: { fiveMin: 15, oneHour: 10, twentyFourHour: 5 },
  merchantVelocityThreshold: { fiveMin: 20 },
  merchantVelocityWeight: { fiveMin: 10 },
  deviceSignalWeightFactor: 0.3,
};

function scoreVelocityDimension(
  counts: VelocityWindowCounts | undefined,
  thresholds: Partial<VelocityWindowCounts>,
  weights: Partial<Record<keyof VelocityWindowCounts, number>>,
  flagPrefix: string,
  flags: string[],
): number {
  if (!counts) return 0;
  let contribution = 0;
  for (const window of ['fiveMin', 'oneHour', 'twentyFourHour'] as const) {
    const threshold = thresholds[window];
    if (threshold === undefined) continue;
    if (counts[window] >= threshold) {
      contribution += weights[window] ?? 0;
      flags.push(`${flagPrefix}_${window.toUpperCase()}_HIGH`);
    }
  }
  return contribution;
}

export function evaluateFraudSignals(
  input: FraudSignalInput,
  thresholds: FraudSignalThresholds = DEFAULT_FRAUD_SIGNAL_THRESHOLDS,
): FraudSignalAssessment {
  const flags: string[] = [];
  let scoreContribution = 0;

  scoreContribution += scoreVelocityDimension(
    input.velocity?.device,
    thresholds.deviceVelocityThresholds,
    thresholds.deviceVelocityWeights,
    'DEVICE_VELOCITY',
    flags,
  );
  scoreContribution += scoreVelocityDimension(
    input.velocity?.ip,
    thresholds.ipVelocityThresholds,
    thresholds.ipVelocityWeights,
    'IP_VELOCITY',
    flags,
  );
  scoreContribution += scoreVelocityDimension(
    input.velocity?.merchant,
    thresholds.merchantVelocityThreshold,
    thresholds.merchantVelocityWeight,
    'MERCHANT_VELOCITY',
    flags,
  );

  if (input.device) {
    scoreContribution += Math.round(input.device.riskScore * thresholds.deviceSignalWeightFactor);
    flags.push(...input.device.flags);
  }

  return { scoreContribution, flags };
}
