import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeviceFingerprintPort, DeviceFingerprintResolution } from '../../ports/outbound/device-fingerprint.port';

/**
 * Mock Device Fingerprint Adapter
 * Calls scripts/mock-psp/server.js's `/device-fingerprint/resolve` endpoint
 * — same "point at a local mock in tests/dev" pattern as
 * MockKYCProviderAdapter/MockSanctionsScreeningAdapter. Deterministic by
 * fixture marker in `fingerprintId` (case-insensitive): containing
 * `SUSPICIOUS` -> high risk score + `KNOWN_BAD_DEVICE`, anything else ->
 * clean. The default (`DEVICE_FINGERPRINT_PROVIDER` unset or `mock`) so
 * local dev/e2e don't need a real self-hosted signal-matching service
 * running. See `SelfHostedDeviceFingerprintAdapter` for the real
 * alternative this same port also supports.
 */
@Injectable()
export class MockDeviceFingerprintAdapter extends DeviceFingerprintPort {
  private readonly logger = new Logger(MockDeviceFingerprintAdapter.name);
  private readonly baseUrl: string;

  constructor(private readonly configService: ConfigService) {
    super();
    this.baseUrl = configService.get<string>(
      'DEVICE_FINGERPRINT_PROVIDER_URL',
      'http://localhost:4000/device-fingerprint',
    );
  }

  async resolve(fingerprintId: string): Promise<DeviceFingerprintResolution> {
    const response = await fetch(`${this.baseUrl}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprintId }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Device fingerprint provider request failed (${response.status}): ${body}`);
    }

    const body = await response.json();
    this.logger.log(`Device fingerprint resolution for "${fingerprintId}": riskScore=${body.riskScore}`);
    return { riskScore: body.riskScore ?? 0, flags: body.flags ?? [] };
  }
}
