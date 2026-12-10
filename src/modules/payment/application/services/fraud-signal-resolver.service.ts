import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CachePort } from '../../ports/outbound/cache.port';
import { DeviceFingerprintPort } from '../../ports/outbound/device-fingerprint.port';
import {
  evaluateFraudSignals,
  FraudSignalAssessment,
  FraudSignalThresholds,
  DEFAULT_FRAUD_SIGNAL_THRESHOLDS,
  VelocityWindowCounts,
} from '../../domain/services/fraud-signal-scoring';

const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const TWENTY_FOUR_HOUR_MS = 24 * 60 * 60 * 1000;

/**
 * Fraud Signal Resolver (Application Service)
 * Resolves velocity counts (device/IP/merchant) via `CachePort` and the
 * device-fingerprint risk signal via `DeviceFingerprintPort`, then calls
 * the pure domain function (`evaluateFraudSignals()`) to turn them into a
 * single score contribution — the one call site
 * `PaymentCheckoutSaga.execute()` uses before `PaymentAggregate.calculateRiskScore()`,
 * same "resolve everything needed before the PSP is ever called, in one
 * service" shape as `ChargeLedgerParamsResolverService`.
 *
 * Velocity keys deliberately omit `merchantId` for the device/IP
 * dimensions (the point is cross-merchant correlation — the same device/IP
 * hitting merchant A then merchant B) and deliberately include it for the
 * merchant dimension (a different question: is this one merchant being hit
 * unusually hard). The output exposed to any caller is always an aggregate
 * count, never a reverse lookup into which other merchant/transaction
 * contributed to it — `incrWithWindow()` only ever returns a number, so
 * there is no way for a caller of this service to
 * even ask for more than that.
 */
@Injectable()
export class FraudSignalResolverService {
  private readonly logger = new Logger(FraudSignalResolverService.name);
  private readonly thresholds: FraudSignalThresholds;

  constructor(
    private readonly cache: CachePort,
    private readonly deviceFingerprint: DeviceFingerprintPort,
    configService: ConfigService,
  ) {
    // Overridable per-deployment without a code change — same idiom
    // RiskTieringService's RISK_TIER_HIGH_THRESHOLD/RISK_TIER_MEDIUM_THRESHOLD
    // already uses. Only the three fiveMin/oneHour/twentyFourHour numbers
    // per dimension are overridable (the weights/factor stay at their
    // documented defaults) — these three are the ones a real deployment's
    // actual traffic volume would need to recalibrate, independent of the
    // relative weighting between dimensions.
    this.thresholds = {
      ...DEFAULT_FRAUD_SIGNAL_THRESHOLDS,
      deviceVelocityThresholds: this.readWindowOverrides(
        configService,
        'FRAUD_DEVICE_VELOCITY',
        DEFAULT_FRAUD_SIGNAL_THRESHOLDS.deviceVelocityThresholds,
      ),
      ipVelocityThresholds: this.readWindowOverrides(
        configService,
        'FRAUD_IP_VELOCITY',
        DEFAULT_FRAUD_SIGNAL_THRESHOLDS.ipVelocityThresholds,
      ),
      merchantVelocityThreshold: this.readWindowOverrides(
        configService,
        'FRAUD_MERCHANT_VELOCITY',
        DEFAULT_FRAUD_SIGNAL_THRESHOLDS.merchantVelocityThreshold,
      ),
    };
  }

  private readWindowOverrides(
    configService: ConfigService,
    envPrefix: string,
    defaults: Partial<VelocityWindowCounts>,
  ): Partial<VelocityWindowCounts> {
    const result: Partial<VelocityWindowCounts> = {};
    for (const [window, envSuffix] of [
      ['fiveMin', 'FIVEMIN'],
      ['oneHour', 'ONEHOUR'],
      ['twentyFourHour', 'TWENTYFOURHOUR'],
    ] as const) {
      if (defaults[window] === undefined) continue;
      result[window] = Number(configService.get(`${envPrefix}_${envSuffix}_THRESHOLD`, defaults[window]));
    }
    return result;
  }

  async resolve(params: {
    merchantId: string;
    deviceFingerprintId?: string;
    /** Already extracted server-side from the live request (e.g. `req.ip`) — never merchant-supplied, so this is never a `ChargePaymentDto` field. Omitted on the deferred ChargeApprovalService.approve() replay path, which has no live request to extract an IP from — see that call site's own comment. */
    clientIp?: string;
    /** Optional raw signal metadata the checkout script may also send, forwarded to `DeviceFingerprintPort.resolve()` for the self-hosted adapter's own consistency checks. */
    deviceSignalMetadata?: Record<string, unknown>;
  }): Promise<FraudSignalAssessment> {
    const [deviceVelocity, ipVelocity, merchantVelocity, deviceSignal] = await Promise.all([
      params.deviceFingerprintId
        ? this.countWindows(`fraud:velocity:device:${params.deviceFingerprintId}`)
        : Promise.resolve(undefined),
      params.clientIp
        ? this.countWindows(`fraud:velocity:ip:${this.hashIp(params.clientIp)}`)
        : Promise.resolve(undefined),
      this.countWindows(`fraud:velocity:merchant:${params.merchantId}`),
      params.deviceFingerprintId
        ? this.deviceFingerprint
            .resolve(params.deviceFingerprintId, params.deviceSignalMetadata)
            .catch((err: unknown) => {
              // A device-fingerprint provider outage shouldn't block a charge —
              // same "best-effort, never blocks the real charge" posture
              // PaymentController.charge()'s presentment-currency lookup already
              // uses. Falls back to "no device signal," not "treat as safe."
              this.logger.warn(
                `Device fingerprint resolution failed for "${params.deviceFingerprintId}", proceeding without it: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
              return undefined;
            })
        : Promise.resolve(undefined),
    ]);

    return evaluateFraudSignals(
      {
        velocity: { device: deviceVelocity, ip: ipVelocity, merchant: merchantVelocity },
        device: deviceSignal,
      },
      this.thresholds,
    );
  }

  private async countWindows(key: string): Promise<VelocityWindowCounts> {
    const [fiveMin, oneHour, twentyFourHour] = await Promise.all([
      this.cache.incrWithWindow(`${key}:5m`, FIVE_MIN_MS),
      this.cache.incrWithWindow(`${key}:1h`, ONE_HOUR_MS),
      this.cache.incrWithWindow(`${key}:24h`, TWENTY_FOUR_HOUR_MS),
    ]);
    return { fiveMin, oneHour, twentyFourHour };
  }

  // Not a security control — just keeps a raw IP out of Redis key names in
  // logs/dumps. A real deployment should already avoid storing raw IPs
  // longer than necessary; this is a cheap, honest step in that direction,
  // not a claim of anonymization.
  private hashIp(ip: string): string {
    let hash = 0;
    for (let i = 0; i < ip.length; i++) {
      hash = (hash * 31 + ip.charCodeAt(i)) | 0;
    }
    return hash.toString(16);
  }
}
