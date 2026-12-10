import { Injectable } from '@nestjs/common';
import { DeviceFingerprintPort, DeviceFingerprintResolution } from '../../ports/outbound/device-fingerprint.port';

/**
 * Self-Hosted Device Fingerprint Adapter
 * The "real" (non-mock) implementation of `DeviceFingerprintPort`, selected
 * via `DEVICE_FINGERPRINT_PROVIDER=self-hosted` — a self-maintained,
 * publicly-documented rule set rather than a commercial vendor's API: the
 * underlying signals (canvas/WebGL/AudioContext fingerprinting, headless-
 * browser tells) are themselves public, long-published research rather
 * than a secret this platform would need to license. The plan if that
 * stops being good enough is a commercial-grade vendor adapter behind
 * this same port, triggered by a measured false-negative rate once real
 * production data exists (or an operator forcing the switch manually) —
 * a swap-in, without a rewrite.
 *
 * Deliberately rule-based rather than ML — same honesty this codebase
 * already applies to `PaymentAggregate.calculateRiskScore()` (see that
 * method's own "(In real implementation, check merchant history)"
 * comment): these are the well-known, publicly-documented headless/
 * automation tells, without any claim of sophistication this platform
 * can't back up. `rawSignalMetadata` is optional and, when absent, this
 * resolves to a neutral "no anomaly detected" result rather than
 * fabricating a score from nothing — a checkout page that only sends
 * the opaque `fingerprintId` (no raw signal metadata) gets
 * velocity-based risk only (see `FraudSignalResolverService`), with no
 * device-consistency risk from this adapter.
 */
@Injectable()
export class SelfHostedDeviceFingerprintAdapter extends DeviceFingerprintPort {
  async resolve(
    _fingerprintId: string,
    rawSignalMetadata?: Record<string, unknown>,
  ): Promise<DeviceFingerprintResolution> {
    if (!rawSignalMetadata) {
      return { riskScore: 0, flags: [] };
    }

    const flags: string[] = [];
    let riskScore = 0;

    // navigator.webdriver — the standard, publicly-documented automation
    // tell every mainstream browser sets when driven by Selenium/Puppeteer/
    // Playwright, absent any deliberate evasion.
    if (rawSignalMetadata.webdriver === true) {
      flags.push('HEADLESS_BROWSER_SUSPECTED');
      riskScore += 60;
    }

    // A real HeadlessChrome user agent string, or navigator.hardwareConcurrency
    // reporting 0 — both are defaults several headless setups still leave
    // unmasked.
    const userAgent = typeof rawSignalMetadata.userAgent === 'string' ? rawSignalMetadata.userAgent : '';
    if (/HeadlessChrome/i.test(userAgent)) {
      flags.push('HEADLESS_BROWSER_SUSPECTED');
      riskScore += 60;
    }
    if (rawSignalMetadata.hardwareConcurrency === 0) {
      flags.push('INCONSISTENT_BROWSER_SIGNALS');
      riskScore += 20;
    }

    // No plugins *and* no languages reported is the common headless-default
    // combination — either one alone is a normal, privacy-hardened browser.
    const pluginsLength = Array.isArray(rawSignalMetadata.plugins) ? rawSignalMetadata.plugins.length : undefined;
    const languagesLength = Array.isArray(rawSignalMetadata.languages) ? rawSignalMetadata.languages.length : undefined;
    if (pluginsLength === 0 && languagesLength === 0) {
      flags.push('INCONSISTENT_BROWSER_SIGNALS');
      riskScore += 15;
    }

    return { riskScore: Math.min(riskScore, 100), flags: [...new Set(flags)] };
  }
}
