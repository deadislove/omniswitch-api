import { evaluateFraudSignals } from './fraud-signal-scoring';

describe('evaluateFraudSignals', () => {
  it('contributes nothing when no signal is supplied — existing callers unaffected', () => {
    const result = evaluateFraudSignals({});
    expect(result.scoreContribution).toBe(0);
    expect(result.flags).toEqual([]);
  });

  it('flags and scores high device velocity in the 5-minute window', () => {
    const result = evaluateFraudSignals({
      velocity: { device: { fiveMin: 5, oneHour: 0, twentyFourHour: 0 } },
    });
    expect(result.scoreContribution).toBe(25);
    expect(result.flags).toEqual(['DEVICE_VELOCITY_FIVEMIN_HIGH']);
  });

  it('does not flag device velocity below threshold', () => {
    const result = evaluateFraudSignals({
      velocity: { device: { fiveMin: 4, oneHour: 14, twentyFourHour: 49 } },
    });
    expect(result.scoreContribution).toBe(0);
    expect(result.flags).toEqual([]);
  });

  it('stacks contributions across multiple windows of the same dimension', () => {
    const result = evaluateFraudSignals({
      velocity: { device: { fiveMin: 5, oneHour: 15, twentyFourHour: 50 } },
    });
    expect(result.scoreContribution).toBe(25 + 15 + 10);
    expect(result.flags).toEqual([
      'DEVICE_VELOCITY_FIVEMIN_HIGH',
      'DEVICE_VELOCITY_ONEHOUR_HIGH',
      'DEVICE_VELOCITY_TWENTYFOURHOUR_HIGH',
    ]);
  });

  it('weighs IP velocity lower than device velocity at the same window', () => {
    const deviceResult = evaluateFraudSignals({
      velocity: { device: { fiveMin: 5, oneHour: 0, twentyFourHour: 0 } },
    });
    const ipResult = evaluateFraudSignals({
      velocity: { ip: { fiveMin: 200, oneHour: 0, twentyFourHour: 0 } },
    });
    expect(ipResult.scoreContribution).toBeLessThan(deviceResult.scoreContribution);
  });

  it('scores merchant velocity independently of device/IP velocity', () => {
    const result = evaluateFraudSignals({
      velocity: { merchant: { fiveMin: 20, oneHour: 0, twentyFourHour: 0 } },
    });
    expect(result.scoreContribution).toBe(10);
    expect(result.flags).toEqual(['MERCHANT_VELOCITY_FIVEMIN_HIGH']);
  });

  it('adds a weighted contribution and carries through flags from the device fingerprint signal', () => {
    const result = evaluateFraudSignals({
      device: { riskScore: 100, flags: ['KNOWN_BAD_DEVICE'] },
    });
    expect(result.scoreContribution).toBe(30);
    expect(result.flags).toEqual(['KNOWN_BAD_DEVICE']);
  });

  it('combines velocity and device signals additively', () => {
    const result = evaluateFraudSignals({
      velocity: { device: { fiveMin: 5, oneHour: 0, twentyFourHour: 0 } },
      device: { riskScore: 50, flags: ['HEADLESS_BROWSER_SUSPECTED'] },
    });
    expect(result.scoreContribution).toBe(25 + 15);
    expect(result.flags).toEqual(['DEVICE_VELOCITY_FIVEMIN_HIGH', 'HEADLESS_BROWSER_SUSPECTED']);
  });
});
