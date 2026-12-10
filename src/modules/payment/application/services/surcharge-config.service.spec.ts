import { SurchargeConfigService } from './surcharge-config.service';
import { PspFeeScheduleService } from './psp-fee-schedule.service';

function makeConfigService(values: Record<string, string> = {}) {
  return { get: (key: string, def: unknown) => (key in values ? values[key] : def) } as any;
}

function makeFeeSchedule(stripePercent = 2.9, adyenPercent = 0.3) {
  return {
    getSchedule: (provider: 'STRIPE' | 'ADYEN') => ({
      feePercentage: provider === 'STRIPE' ? stripePercent : adyenPercent,
      fixedFeeMinorUnits: 30,
    }),
  } as unknown as PspFeeScheduleService;
}

describe('SurchargeConfigService', () => {
  it('defaults each PSP cap to PspFeeScheduleService\'s own percentage (converted to bps) when no env var is set', () => {
    const service = new SurchargeConfigService(makeConfigService(), makeFeeSchedule(2.9, 0.3));
    expect(service.getCapBps('STRIPE')).toBe(290);
    expect(service.getCapBps('ADYEN')).toBe(30);
  });

  it('honors an explicit SURCHARGE_CAP_BPS_* override over the PspFeeScheduleService-derived default', () => {
    const service = new SurchargeConfigService(
      makeConfigService({ SURCHARGE_CAP_BPS_STRIPE: '150' }),
      makeFeeSchedule(2.9, 0.3),
    );
    expect(service.getCapBps('STRIPE')).toBe(150);
    expect(service.getCapBps('ADYEN')).toBe(30);
  });

  it('getEffectiveCapBps returns the minimum across every entitled provider, never the maximum', () => {
    const service = new SurchargeConfigService(makeConfigService(), makeFeeSchedule(2.9, 0.3));
    expect(service.getEffectiveCapBps(['STRIPE', 'ADYEN'])).toBe(30);
  });

  it('getEffectiveCapBps falls back to every configured provider when no entitlement restriction is given', () => {
    const service = new SurchargeConfigService(makeConfigService(), makeFeeSchedule(2.9, 0.3));
    expect(service.getEffectiveCapBps(undefined)).toBe(30);
    expect(service.getEffectiveCapBps([])).toBe(30);
  });

  it('getEffectiveCapBps ignores an unconfigured provider (e.g. PAYPAL) rather than treating it as a zero cap', () => {
    const service = new SurchargeConfigService(makeConfigService(), makeFeeSchedule(2.9, 0.3));
    expect(service.getEffectiveCapBps(['STRIPE', 'PAYPAL'] as any)).toBe(290);
  });

  it('parses SURCHARGE_BANNED_REGIONS as a comma-separated, trimmed, case-insensitive set', () => {
    const service = new SurchargeConfigService(
      makeConfigService({ SURCHARGE_BANNED_REGIONS: ' us, Ca ,GB ' }),
      makeFeeSchedule(),
    );
    expect(service.isRegionBanned('US')).toBe(true);
    expect(service.isRegionBanned('ca')).toBe(true);
    expect(service.isRegionBanned('gb')).toBe(true);
    expect(service.isRegionBanned('AU')).toBe(false);
  });

  it('treats an empty/unset SURCHARGE_BANNED_REGIONS as no bans at all', () => {
    const service = new SurchargeConfigService(makeConfigService(), makeFeeSchedule());
    expect(service.isRegionBanned('US')).toBe(false);
    expect(service.isRegionBanned(undefined)).toBe(false);
  });
});
