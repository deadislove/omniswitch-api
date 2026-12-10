/**
 * Device Fingerprint Port (Outbound)
 * Resolves an opaque, client-supplied device fingerprint ID (computed by a
 * checkout-page script this platform doesn't own) into a risk signal: a
 * 0-100 score plus named flags for *why*, deliberately wide enough (score +
 * flags + metadata) that a future adapter swap (self-hosted → a commercial-
 * grade vendor, once a measured false-negative rate justifies the cost)
 * only has to map onto this same shape, without forcing a redesign of
 * the caller. That swap does reset per-device history — a new adapter
 * computes fingerprint IDs differently — a known limitation to plan
 * around, since this port's own abstraction doesn't solve it.
 *
 * Same "single external call, Mock vs real adapter selected via an env var"
 * shape as `KYCProviderPort`/`FXRateProviderPort` — selected via
 * `DEVICE_FINGERPRINT_PROVIDER` (`mock` (default) / `self-hosted`) in
 * `payment.module.ts`.
 */
export interface DeviceFingerprintResolution {
  /** 0-100. */
  riskScore: number;
  /** Named reasons behind the score — e.g. `HEADLESS_BROWSER_SUSPECTED`, `KNOWN_BAD_DEVICE`. */
  flags: string[];
}

export abstract class DeviceFingerprintPort {
  /**
   * @param fingerprintId The opaque ID the checkout page's script computed — never raw signal data.
   * @param rawSignalMetadata Optional raw signal metadata the checkout script may also send (e.g. for the self-hosted adapter's own consistency checks) — a vendor-backed adapter would typically ignore this and resolve purely from `fingerprintId`.
   */
  abstract resolve(
    fingerprintId: string,
    rawSignalMetadata?: Record<string, unknown>,
  ): Promise<DeviceFingerprintResolution>;
}
