/**
 * Generates a synthetic population of charge attempts to calibrate
 * `evaluateFraudSignals()` (velocity + device-fingerprint scoring) against
 * — a stand-in for real traffic, since this repository has no real fraud/
 * chargeback-linked velocity history. Same "seeded PRNG, deliberately
 * realistic generative story, synthetic ground truth kept aside as an
 * answer key" posture as `generate-synthetic-agent-charges.ts`, a
 * genuinely separate domain from either existing generator so this gets
 * its own independent seed.
 *
 * Models THREE scenarios, not two — the three-way split is the entire
 * point of this calibration, not an arbitrary choice:
 *
 * - `NORMAL` (95%): an ordinary charge. Low velocity everywhere, no
 *   device-consistency red flags.
 * - `CARD_TESTING_ATTACK` (3%): a bot/script running many attempts
 *   through the *same* device fingerprint (high device velocity),
 *   usually against one merchant (high merchant velocity), from a small
 *   number of IPs (moderate-high IP velocity — not every attacker
 *   bothers rotating IPs), sometimes with an unmasked automation tell.
 *   This is the true positive this feature exists to catch.
 * - `LEGITIMATE_SHARED_IP` (2%): the exact pattern that caused a real
 *   regression during this feature's own e2e testing — many *distinct*
 *   legitimate devices/customers sharing one IP (a busy storefront behind
 *   one gateway, an office network, or — concretely how this was found —
 *   this project's own e2e suite, where every request shares one loopback
 *   IP). High IP velocity, but *low* device velocity (each customer has
 *   their own device fingerprint) and no red flags. This is the false
 *   positive this feature must NOT produce — modeled as its own category
 *   specifically so the calibration script below can report this
 *   subgroup's false-positive rate on its own, not averaged away into the
 *   overall LEGITIMATE number.
 *
 * Run:
 *   npx ts-node -r tsconfig-paths/register scripts/calibration/generate-synthetic-fraud-signals.ts
 * Writes scripts/calibration/synthetic-fraud-signals.json, consumed by
 * calibrate-fraud-signal-scoring.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { VelocityWindowCounts } from '../../src/modules/payment/domain/services/fraud-signal-scoring';

// Same Mulberry32 PRNG as the other two generators, independent fixed seed
// so regenerating this dataset never shifts either of theirs.
function mulberry32(seed: number): () => number {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(20261026);

export type FraudScenario = 'NORMAL' | 'CARD_TESTING_ATTACK' | 'LEGITIMATE_SHARED_IP';

export interface SyntheticFraudCharge {
  chargeId: string;
  velocity: {
    device: VelocityWindowCounts;
    ip: VelocityWindowCounts;
    merchant: VelocityWindowCounts;
  };
  device: { riskScore: number; flags: string[] };
  /**
   * Not observable in reality — whether this charge attempt was
   * genuinely fraudulent. Used only to score the thresholds below, never
   * fed into the scoring itself. `trueLabel` collapses `scenario` to a
   * binary answer key (`CARD_TESTING_ATTACK` -> FRAUD, the other two ->
   * LEGITIMATE) — `scenario` itself is kept too, so the calibration
   * script can report `LEGITIMATE_SHARED_IP`'s false-positive rate as
   * its own number rather than averaged into the overall LEGITIMATE rate.
   */
  scenario: FraudScenario;
  trueLabel: 'FRAUD' | 'LEGITIMATE';
}

const CHARGE_COUNT = 5000;
const SCENARIO_RATES: Record<FraudScenario, number> = {
  CARD_TESTING_ATTACK: 0.03,
  LEGITIMATE_SHARED_IP: 0.02,
  NORMAL: 0.95,
};

// Lightweight pseudo-Poisson via the rng — not a literal Poisson draw, but
// good enough for an illustrative generative story, same tolerance every
// other calibration generator in this codebase already has.
function noisyCount(rate: number): number {
  return Math.max(0, Math.round(rate * (0.4 + rng() * 1.2)));
}

// Window counts are monotonically non-decreasing by construction (a
// 1-hour window necessarily contains its own 5-minute window's events,
// same for 24h/1h) — generated as fiveMin plus independent *additional*
// activity for the wider windows, not three unrelated random numbers.
function generateVelocityWindow(fiveMinRate: number, extraHourlyRate: number, extraDailyRate: number): VelocityWindowCounts {
  const fiveMin = noisyCount(fiveMinRate);
  const oneHour = fiveMin + noisyCount(extraHourlyRate);
  const twentyFourHour = oneHour + noisyCount(extraDailyRate);
  return { fiveMin, oneHour, twentyFourHour };
}

function generateCharge(id: number, scenario: FraudScenario): SyntheticFraudCharge {
  let velocity: SyntheticFraudCharge['velocity'];
  let device: SyntheticFraudCharge['device'];

  if (scenario === 'CARD_TESTING_ATTACK') {
    // Not every attack looks the same — modeled as two sub-profiles so
    // recall isn't trivially 100%: an "aggressive" bot (70%) hammering
    // fast, and a "stealthy" one (30%) deliberately testing only a
    // handful of cards slowly, specifically to stay under velocity
    // thresholds — a real, known limitation of pure velocity-based
    // detection, not something this calibration should hide by only
    // modeling the easy-to-catch case.
    const isAggressive = rng() < 0.7;
    if (isAggressive) {
      velocity = {
        device: generateVelocityWindow(15, 20, 15),
        ip: generateVelocityWindow(8, 10, 10),
        merchant: generateVelocityWindow(30, 20, 10),
      };
    } else {
      velocity = {
        device: generateVelocityWindow(2, 3, 5),
        ip: generateVelocityWindow(1, 2, 4),
        merchant: generateVelocityWindow(2, 3, 6),
      };
    }
    // Not every bot leaves an unmasked automation tell — modeled as a
    // coin flip, not a certainty.
    device = rng() < 0.4 ? { riskScore: 60 + rng() * 40, flags: ['HEADLESS_BROWSER_SUSPECTED'] } : { riskScore: 0, flags: [] };
  } else if (scenario === 'LEGITIMATE_SHARED_IP') {
    // Most of this scenario (80%) is ordinary shared-IP traffic; a 20%
    // tail ("flash sale") deliberately pushes IP volume high enough to
    // sometimes overlap the actual IP velocity thresholds — specifically
    // so the calibration below can report whether that overlap actually
    // produces false positives, rather than only modeling comfortably
    // sub-threshold shared-IP traffic.
    const isFlashSale = rng() < 0.2;
    velocity = {
      device: generateVelocityWindow(0.5, 1, 2),
      ip: isFlashSale ? generateVelocityWindow(180, 350, 1200) : generateVelocityWindow(60, 150, 400),
      merchant: generateVelocityWindow(1, 2, 5),
    };
    device = { riskScore: 0, flags: [] };
  } else {
    // NORMAL — an ordinary repeat customer, low everywhere.
    velocity = {
      device: generateVelocityWindow(0.3, 0.5, 1),
      ip: generateVelocityWindow(0.5, 1, 3),
      merchant: generateVelocityWindow(1, 3, 8),
    };
    device = { riskScore: 0, flags: [] };
  }

  return {
    chargeId: `synthetic_fraud_charge_${id}`,
    velocity,
    device,
    scenario,
    trueLabel: scenario === 'CARD_TESTING_ATTACK' ? 'FRAUD' : 'LEGITIMATE',
  };
}

function pickScenario(): FraudScenario {
  const r = rng();
  if (r < SCENARIO_RATES.CARD_TESTING_ATTACK) return 'CARD_TESTING_ATTACK';
  if (r < SCENARIO_RATES.CARD_TESTING_ATTACK + SCENARIO_RATES.LEGITIMATE_SHARED_IP) return 'LEGITIMATE_SHARED_IP';
  return 'NORMAL';
}

function main(): void {
  const charges: SyntheticFraudCharge[] = [];
  for (let i = 0; i < CHARGE_COUNT; i++) {
    charges.push(generateCharge(i, pickScenario()));
  }
  const outPath = path.join(__dirname, 'synthetic-fraud-signals.json');
  fs.writeFileSync(outPath, JSON.stringify({ charges }, null, 2));
  const counts = charges.reduce(
    (acc, c) => ({ ...acc, [c.scenario]: (acc[c.scenario] ?? 0) + 1 }),
    {} as Record<FraudScenario, number>,
  );
  console.log(`Wrote ${charges.length} synthetic fraud charges to ${outPath}`);
  console.log(counts);
}

if (require.main === module) {
  main();
}
