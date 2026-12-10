import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PSPProvider } from '../../domain/aggregates/payment.aggregate';
import { PspFeeScheduleService } from './psp-fee-schedule.service';

/**
 * Surcharge Config Service
 * Env-var-backed configuration for the two surcharge inputs that aren't
 * domain logic: the per-PSP cap (basis points, checked against the base
 * charge amount) and the list of regions where surcharging is banned
 * outright. Same "tunable list lives in config rather than a hardcoded
 * constant or a new table" posture as `PspFeeScheduleService` — this
 * deployment's actual values live in config, without needing a code
 * change, and this list changes at the pace of legislation (infrequent,
 * high-stakes), so a redeploy per change is not a burden that justifies
 * an admin-editable registry table.
 *
 * `capBpsByProvider` is deliberately **not** the same config value
 * `PspFeeScheduleService` uses for smart-routing's cost estimate, even
 * though the placeholder default below starts from that number. Those two
 * numbers answer different questions — "what does this deployment
 * actually pay this PSP" vs. "what can a merchant legally pass through as
 * a surcharge" — and tying them to the same config source would mean a
 * routing-estimate tweak silently moves a legal compliance cap, or vice
 * versa. Which cost basis (pure interchange vs. the full merchant
 * discount rate `PspFeeScheduleService` represents) the card network
 * rules actually require is still an open legal question, still awaiting
 * confirmation by counsel. Until that's
 * answered, `SURCHARGE_CAP_BPS_STRIPE`/`SURCHARGE_CAP_BPS_ADYEN` default to
 * `PspFeeScheduleService`'s own percentage (converted to bps) purely as a
 * placeholder — explicitly called out as provisional rather than calibrated.
 */
@Injectable()
export class SurchargeConfigService {
  private readonly capBpsByProvider: Partial<Record<PSPProvider, number>>;
  private readonly bannedRegions: Set<string>;

  constructor(
    configService: ConfigService,
    pspFeeSchedule: PspFeeScheduleService,
  ) {
    this.capBpsByProvider = {
      STRIPE: Number(
        configService.get('SURCHARGE_CAP_BPS_STRIPE', Math.round(pspFeeSchedule.getSchedule('STRIPE').feePercentage * 100)),
      ),
      ADYEN: Number(
        configService.get('SURCHARGE_CAP_BPS_ADYEN', Math.round(pspFeeSchedule.getSchedule('ADYEN').feePercentage * 100)),
      ),
    };
    this.bannedRegions = new Set(
      configService
        .get('SURCHARGE_BANNED_REGIONS', '')
        .split(',')
        .map((region: string) => region.trim().toUpperCase())
        .filter((region: string) => region.length > 0),
    );
  }

  getCapBps(provider: PSPProvider): number {
    return this.capBpsByProvider[provider] ?? 0;
  }

  /**
   * The cap shown to the caller *before* smart routing has picked a PSP —
   * surcharge disclosure has to happen at checkout time, before this
   * platform's internal PSP choice is even made, so the cap can't depend
   * on which PSP ends up processing the charge. Conservative by
   * construction: the minimum across every PSP this merchant is entitled
   * to route to, so whichever one smart routing (or its fallback) actually
   * picks, the surcharge already charged to the card never exceeds *that*
   * PSP's cap either. `enabledProviders` undefined/empty means "no
   * merchant-specific restriction" (same convention
   * `ChargeLedgerParamsResolverService`/`SmartRoutingStrategy` already use
   * for that field) — falls back to every provider this service has a
   * configured cap for.
   */
  getEffectiveCapBps(enabledProviders?: PSPProvider[]): number {
    const candidates =
      enabledProviders && enabledProviders.length > 0
        ? enabledProviders
        : (Object.keys(this.capBpsByProvider) as PSPProvider[]);
    const caps = candidates.map((provider) => this.getCapBps(provider)).filter((bps) => bps > 0);
    return caps.length > 0 ? Math.min(...caps) : 0;
  }

  /** Country-level only — see `validateSurcharge()`'s own docblock for why. */
  isRegionBanned(region?: string): boolean {
    return !!region && this.bannedRegions.has(region.toUpperCase());
  }

  getBannedRegions(): Set<string> {
    return this.bannedRegions;
  }
}
