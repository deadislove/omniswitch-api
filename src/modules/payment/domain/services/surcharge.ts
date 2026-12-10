import { Money } from '../value-objects/money.vo';

export type SurchargeRejectionCode = 'DISCLOSURE_NOT_ACKNOWLEDGED' | 'EXCEEDS_CAP' | 'BANNED_REGION';

export interface SurchargeValidationResult {
  allowed: boolean;
  rejectionCode?: SurchargeRejectionCode;
  /** The maximum surcharge this charge could carry under `capBps` — useful for the rejection message even when the request didn't ask for this much. */
  capAmount: Money;
}

/**
 * Pure, synchronous surcharge validation — same posture as
 * `evaluateFraudSignals()`/`evaluateInterchangeQualification()`: no PSP/DB
 * calls, every input already resolved by the caller
 * (`SurchargeConfigService` for `capBps`/`bannedRegions`,
 * `ChargeLedgerParamsResolverService`-adjacent lookups for the rest).
 *
 * Three checks, evaluated in a fixed order so the rejection reason a
 * caller sees is always the most fundamental one that actually blocks the
 * charge, independent of whichever happened to be coded first:
 * 1. Disclosure — a surcharge with no attested disclosure is never
 *    allowed, regardless of how small it is or where the card is from.
 *    This is the one surcharge-specific attestation this backend can
 *    enforce at all (see `ChargePaymentDto.surchargeDisclosureAcknowledged`'s
 *    own docblock for why: this is an API with no checkout UI of its own).
 * 2. Banned region — some jurisdictions prohibit surcharging outright;
 *    no cap calculation makes a prohibited surcharge acceptable.
 * 3. Cap — Visa/Mastercard rules require the surcharge not exceed the
 *    merchant's actual cost of acceptance. See
 *    `SurchargeConfigService`'s own docblock for why this cap is
 *    presently a placeholder pending legal confirmation of which cost
 *    basis the rule actually means — the *mechanism* (reject anything
 *    over `capBps`) is real and enforced now; only the specific number
 *    is provisional.
 *
 * `region` is deliberately country-level only (`BinInfo.country`, the
 * card's issuing country — same proxy this codebase already uses for
 * `PaymentAggregate._durbinDebitCnpInScope` and `BinInfo.isEuropean()`),
 * not state/province-level. Some US states have their own surcharge
 * restrictions distinct from federal rules, but nothing in this data
 * model captures a transaction's state/province — enforcing that would
 * need a billing address field this platform doesn't collect. This is a
 * known, documented gap (see
 * `docs/business-domain/ledger-and-settlement.md`'s surcharge section),
 * not an oversight.
 */
export function validateSurcharge(params: {
  baseAmount: Money;
  surchargeAmount: Money;
  disclosureAcknowledged: boolean;
  region?: string;
  capBps: number;
  bannedRegions: Set<string>;
}): SurchargeValidationResult {
  const capAmount = params.baseAmount.multiply(params.capBps / 10_000);

  if (!params.disclosureAcknowledged) {
    return { allowed: false, rejectionCode: 'DISCLOSURE_NOT_ACKNOWLEDGED', capAmount };
  }
  if (params.region && params.bannedRegions.has(params.region.toUpperCase())) {
    return { allowed: false, rejectionCode: 'BANNED_REGION', capAmount };
  }
  if (params.surchargeAmount.amountMinorUnits > capAmount.amountMinorUnits) {
    return { allowed: false, rejectionCode: 'EXCEEDS_CAP', capAmount };
  }
  return { allowed: true, capAmount };
}
