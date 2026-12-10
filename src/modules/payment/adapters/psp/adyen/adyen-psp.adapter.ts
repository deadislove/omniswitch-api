import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PSPAdapterPort,
  PSPChargeRequest,
  PSPChargeResponse,
  PSPRefundRequest,
  PSPRefundResponse,
  PSPCaptureRequest,
  PSPCaptureResponse,
  PSPCancelRequest,
  PSPCancelResponse,
  PSPSettlementTransaction,
  PSPFeeStatement,
  PSPDisputeEvidenceResponse,
  PSPVerifyPaymentMethodRequest,
  PSPVerifyPaymentMethodResponse,
  PSPQueryOutcomeResult,
  PSPRiskSignal,
} from '../../../ports/outbound/psp-adapter.port';
import { PSPProvider } from '../../../domain/aggregates/payment.aggregate';
import { PSPHealthStatus } from '../../../domain/services/smart-routing.strategy';
import { RedisCircuitBreakerService } from '../../circuit-breaker/redis-circuit-breaker.service';
import { Money } from '../../../domain/value-objects/money.vo';
import { Semaphore } from '../../../../../shared/utils/semaphore';
import { PspFeeScheduleService } from '../../../application/services/psp-fee-schedule.service';

/**
 * Adyen PSP Adapter
 * Implements PSPAdapterPort for Adyen payment processing.
 * Preferred for European transactions (PSD2/SCA compliance).
 * Circuit breaker state and health metrics live in Redis (RedisCircuitBreakerService),
 * shared across every replica — see that service's docblock for why.
 */
@Injectable()
export class AdyenPSPAdapter extends PSPAdapterPort {
  readonly provider: PSPProvider = 'ADYEN';
  private readonly logger = new Logger(AdyenPSPAdapter.name);
  private readonly apiKey: string;
  private readonly merchantAccount: string;
  private readonly baseUrl: string;
  private readonly bulkhead: Semaphore;
  // Not DI-injected — see the matching comment in StripePSPAdapter for why.
  private readonly feeSchedule: PspFeeScheduleService;

  constructor(
    private readonly configService: ConfigService,
    private readonly circuitBreaker: RedisCircuitBreakerService,
  ) {
    super();
    this.feeSchedule = new PspFeeScheduleService(configService);
    this.apiKey = configService.get<string>('ADYEN_API_KEY', 'adyen_test_placeholder');
    this.merchantAccount = configService.get<string>('ADYEN_MERCHANT_ACCOUNT', 'TestMerchant');
    this.baseUrl = configService.get<string>('ADYEN_BASE_URL', 'https://checkout-test.adyen.com/v71');
    // Caps how many concurrent outbound calls to Adyen this pod will have
    // in flight at once — see makeRequest() below, a bulkhead against one
    // degrading dependency exhausting this pod's own connection pool.
    // In-memory/per-pod rather than Redis-backed: this protects only this
    // pod's own connection pool/event loop capacity, never a cross-replica quota.
    // Read directly from process.env (not configService.get, which
    // doesn't coerce numeric strings) — same reasoning and pattern as
    // PaymentController's CHARGE_RATE_LIMIT_MAX.
    this.bulkhead = new Semaphore(Number(process.env.PSP_BULKHEAD_MAX_CONCURRENT) || 20);
  }

  async charge(request: PSPChargeRequest): Promise<PSPChargeResponse> {
    await this.circuitBreaker.assertAvailable(this.provider);
    const startTime = Date.now();

    try {
      const body = {
        merchantAccount: this.merchantAccount,
        amount: {
          value: Number(request.amount.amountMinorUnits),
          currency: request.currency,
        },
        reference: request.paymentId,
        paymentMethod: request.paymentMethodId
          ? { type: 'scheme', storedPaymentMethodId: request.paymentMethodId }
          : { type: 'scheme' },
        returnUrl: 'https://your-company.com/checkout/return',
        metadata: {
          // Merchant-supplied custom metadata (ChargePaymentDto.metadata)
          // spread first — the reserved keys below always win if a
          // merchant coincidentally chose the same key name, since object
          // spread order means later keys overwrite earlier ones.
          ...request.metadata,
          paymentId: request.paymentId,
          merchantId: request.merchantId,
          // Hint only — Adyen's own SCA engine decides whether to
          // challenge; see PaymentCheckoutSaga's docblock for why nothing
          // pre-empts that decision on our side.
          ...(request.binCountry ? { binCountry: request.binCountry } : {}),
        },
        additionalData: {
          allow3DS2: 'true',
          // Adyen's classic API doesn't take a per-request manual-capture
          // flag the way Stripe does — "separate capture" is normally an
          // account-level setting in the Customer Area. This flag is a
          // best-effort signal for merchant accounts configured that way;
          // it doesn't change Adyen's actual capture behavior on its own.
          ...(request.captureMethod === 'manual' ? { manualCapture: 'true' } : {}),
        },
        // Real Adyen field name — the cardholder-statement text
        // (StripePSPAdapter forwards the same ChargePaymentDto field as
        // `statement_descriptor`). Only other use this adapter has for it.
        ...(request.statementDescriptor ? { shopperStatement: request.statementDescriptor } : {}),
        // MIT isn't an Adyen `scaExemption` value — real Adyen models
        // "cardholder not present for this charge" via
        // `shopperInteraction: 'ContAuth'` instead (see
        // PSPChargeRequest.scaExemptionRequested's own docblock for why
        // this and the two real scaExemption values below are genuinely
        // different wire mechanisms rather than just a naming choice).
        ...(request.scaExemptionRequested === 'MIT'
          ? { shopperInteraction: 'ContAuth' }
          : request.scaExemptionRequested === 'LOW_VALUE'
            ? { scaExemption: 'lowValue' }
            : request.scaExemptionRequested === 'TRANSACTION_RISK_ANALYSIS'
              ? { scaExemption: 'transactionRiskAnalysis' }
              : {}),
      };

      const response = await this.makeRequest('POST', '/payments', body, request.idempotencyKey);
      await this.circuitBreaker.recordSuccess(this.provider, Date.now() - startTime);

      if (response.resultCode === 'Authorised') {
        if (request.captureMethod === 'manual') {
          return {
            success: false,
            transactionId: response.pspReference,
            status: 'REQUIRES_CAPTURE',
            rawResponse: response,
            riskSignal: this.extractRiskSignal(response),
            ...this.extractCardCheckResult(response),
            ...this.extractScaExemptionIndicator(request, response),
            ...this.extractNetworkTokenization(response),
            ...this.extractPaymentMethodType(response),
          };
        }
        return {
          success: true,
          transactionId: response.pspReference,
          status: 'SUCCEEDED',
          rawResponse: response,
          riskSignal: this.extractRiskSignal(response),
          ...this.extractCardCheckResult(response),
          ...this.extractScaExemptionIndicator(request, response),
          ...this.extractNetworkTokenization(response),
          ...this.extractPaymentMethodType(response),
        };
      }

      if (response.resultCode === 'RedirectShopper' || response.resultCode === 'IdentifyShopper') {
        return {
          success: false,
          transactionId: response.pspReference || request.paymentId,
          status: 'REQUIRES_ACTION',
          actionUrl: response.action?.url,
          rawResponse: response,
        };
      }

      return {
        success: false,
        transactionId: response.pspReference || request.paymentId,
        status: 'FAILED',
        rawResponse: response,
        errorCode: response.refusalReasonCode,
        errorMessage: response.refusalReason,
        riskSignal: this.extractRiskSignal(response),
        ...this.extractCardCheckResult(response),
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Adyen charge failed: ${msg}`);
      throw error;
    }
  }

  /**
   * Real Adyen returns `fraudResult` at the top level of every
   * `/payments` response (Authorised or Refused alike) —
   * `{accountScore, results: [...]}`. `accountScore` is Adyen's own
   * aggregated risk score, higher meaning more suspicious — unlike
   * Stripe, Adyen has no separate categorical "risk level," so
   * `riskLevel` is always left undefined here.
   */
  private extractRiskSignal(response: any): PSPRiskSignal | undefined {
    const score = response.fraudResult?.accountScore;
    if (typeof score !== 'number') return undefined;
    return { riskScore: score };
  }

  /**
   * Real Adyen returns AVS/CVV results under `additionalData` as coded
   * strings (docs.adyen.com/risk-management/avs-checks, .../cvc-checks),
   * e.g. `"4 Address and postal code match"`. Unlike
   * `extractRiskSignal()`'s `fraudResult.accountScore` above (a plain
   * number this adapter is confident it's reading correctly), this mock
   * doesn't attempt to reproduce that full numeric-coded vocabulary —
   * `mock-psp/server.js`'s `/adyen/payments` route returns this port's
   * own normalized `avsResult`/`cvvResult` values directly instead, so
   * this just passes them through rather than translating a code table
   * this project has no way to verify is exactly right.
   */
  private extractCardCheckResult(response: any): {
    avsResult?: PSPChargeResponse['avsResult'];
    cvvResult?: PSPChargeResponse['cvvResult'];
  } {
    const avsResult = response.additionalData?.avsResult;
    const cvvResult = response.additionalData?.cvcResult;
    return {
      ...(avsResult ? { avsResult } : {}),
      ...(cvvResult ? { cvvResult } : {}),
    };
  }

  /**
   * `MIT` was requested via `shopperInteraction: 'ContAuth'` instead of
   * Adyen's `scaExemption` field (see the request-building block above) — there
   * is no issuer-granted/rejected "exemption" to read back for it the
   * way there is for the other two, so this just echoes back what was
   * requested rather than reading a response field that wouldn't carry
   * it. `LOW_VALUE`/`TRANSACTION_RISK_ANALYSIS` read the real
   * `exemptionIndicator` Adyen returns under `additionalData` — which
   * can legitimately differ from what was requested (the issuer's own
   * SCA engine can still reject a requested exemption and challenge
   * anyway).
   */
  private extractScaExemptionIndicator(
    request: PSPChargeRequest,
    response: any,
  ): { scaExemptionIndicator?: PSPChargeResponse['scaExemptionIndicator'] } {
    if (request.scaExemptionRequested === 'MIT') {
      return { scaExemptionIndicator: 'MIT' };
    }
    const indicator = response.additionalData?.exemptionIndicator;
    if (indicator === 'lowValue') return { scaExemptionIndicator: 'LOW_VALUE' };
    if (indicator === 'transactionRiskAnalysis') return { scaExemptionIndicator: 'TRANSACTION_RISK_ANALYSIS' };
    return {};
  }

  /**
   * Real Adyen only populates `additionalData['networkToken.bin']`/
   * `additionalData['networkToken.tokenSummary']` when the merchant
   * account opted into "Network token bin and summary for tokenised
   * payments" (docs.adyen.com/online-payments/network-tokenization) —
   * their presence means this specific authorization actually used a
   * network token. Deliberately not using the top-level
   * `networkTxReference` field as a signal here even though it's
   * related: real Adyen returns that on every approved card payment
   * (it's the network's own reference for *later* MIT/subscription
   * charges rather than evidence that *this* charge itself used a
   * network token), so treating its presence as `networkTokenized` would
   * overstate how often this fires.
   */
  private extractNetworkTokenization(response: any): { networkTokenized?: boolean } {
    const bin = response.additionalData?.['networkToken.bin'];
    const summary = response.additionalData?.['networkToken.tokenSummary'];
    if (!bin && !summary) return {};
    return { networkTokenized: true };
  }

  /**
   * Real Adyen returns this at the top level of an Authorised response:
   * `paymentMethod.type` — `'applepay'`/`'googlepay'` for a wallet
   * charge, `'scheme'` for a typed-in card. Unlike `networkTokenized`
   * above, there's no merchant-account opt-in gate, so `undefined` here
   * (a response shape this mock never actually omits it from) would
   * only happen for a response this adapter has no `paymentMethod` to
   * read at all.
   */
  private extractPaymentMethodType(response: any): { paymentMethodType?: PSPChargeResponse['paymentMethodType'] } {
    const type = response.paymentMethod?.type;
    if (!type) return {};
    return { paymentMethodType: type === 'applepay' || type === 'googlepay' ? 'wallet' : 'card' };
  }

  async refund(request: PSPRefundRequest): Promise<PSPRefundResponse> {
    await this.circuitBreaker.assertAvailable(this.provider);

    try {
      const body = {
        merchantAccount: this.merchantAccount,
        amount: {
          value: Number(request.amount.amountMinorUnits),
          currency: request.amount.currency.code,
        },
        reference: request.refundId,
      };

      const response = await this.makeRequest(
        'POST',
        `/payments/${request.pspTransactionId}/refunds`,
        body,
        request.idempotencyKey,
      );

      return {
        success: true,
        pspRefundId: response.pspReference,
        status: 'PENDING', // Adyen refunds are async
        rawResponse: response,
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      throw error;
    }
  }

  async capture(request: PSPCaptureRequest): Promise<PSPCaptureResponse> {
    await this.circuitBreaker.assertAvailable(this.provider);

    try {
      const body = {
        merchantAccount: this.merchantAccount,
        amount: {
          value: Number(request.amount.amountMinorUnits),
          currency: request.amount.currency.code,
        },
        reference: `capture-${request.paymentId}`,
      };

      const response = await this.makeRequest(
        'POST',
        `/payments/${request.pspTransactionId}/captures`,
        body,
        request.idempotencyKey,
      );

      return {
        success: true,
        pspCaptureId: response.pspReference,
        rawResponse: response,
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      throw error;
    }
  }

  async cancel(request: PSPCancelRequest): Promise<PSPCancelResponse> {
    await this.circuitBreaker.assertAvailable(this.provider);

    try {
      const body = {
        merchantAccount: this.merchantAccount,
        reference: `cancel-${request.paymentId}`,
      };

      const response = await this.makeRequest(
        'POST',
        `/payments/${request.pspTransactionId}/cancels`,
        body,
        request.idempotencyKey,
      );

      return {
        success: true,
        rawResponse: response,
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      throw error;
    }
  }

  /**
   * Real Adyen has no separate SetupIntent-style API the way Stripe
   * does — the equivalent pattern is a zero-value authorization: a real
   * `/payments` call with `amount.value: 0` and `shopperInteraction:
   * 'ContAuth'` (off-session, using a previously-stored credential),
   * which validates the card without moving money. Routed to a
   * dedicated mock path (`/payments/verify`) rather than `/payments`
   * itself purely so the mock server's routing stays simple (no funds
   * move either way, but a $0 "charge" sharing a path with real charges
   * would need extra branching there to never push a settlement row) —
   * a real integration would just add `amount.value: 0` to the same
   * `/payments` call `charge()` already makes.
   */
  async verifyPaymentMethod(request: PSPVerifyPaymentMethodRequest): Promise<PSPVerifyPaymentMethodResponse> {
    await this.circuitBreaker.assertAvailable(this.provider);
    const startTime = Date.now();

    try {
      const body = {
        merchantAccount: this.merchantAccount,
        amount: { value: 0, currency: request.currency },
        reference: `verify-${request.merchantId}-${Date.now()}`,
        paymentMethod: { type: 'scheme', storedPaymentMethodId: request.paymentMethodId },
        shopperInteraction: 'ContAuth',
        metadata: { merchantId: request.merchantId },
      };

      const response = await this.makeRequest('POST', '/payments/verify', body, request.idempotencyKey);
      await this.circuitBreaker.recordSuccess(this.provider, Date.now() - startTime);

      if (response.resultCode === 'Authorised') {
        return { success: true, pspVerificationId: response.pspReference, rawResponse: response };
      }

      return {
        success: false,
        pspVerificationId: response.pspReference,
        rawResponse: response,
        errorCode: response.refusalReasonCode,
        errorMessage: response.refusalReason,
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Adyen payment method verification failed: ${msg}`);
      throw error;
    }
  }

  /**
   * See PSPAdapterPort.queryOutcome's docblock and
   * StripePSPAdapter.queryOutcome's matching comment on why this is a
   * dedicated read-only lookup rather than an idempotency-key replay of
   * the original /payments call.
   */
  async queryOutcome(idempotencyKey: string): Promise<PSPQueryOutcomeResult> {
    await this.circuitBreaker.assertAvailable(this.provider);
    const startTime = Date.now();

    try {
      const response = await this.makeRequest(
        'GET',
        `/payments/lookup?idempotencyKey=${encodeURIComponent(idempotencyKey)}`,
        undefined,
      );
      await this.circuitBreaker.recordSuccess(this.provider, Date.now() - startTime);

      if (!response.found) {
        return { outcome: 'STILL_UNKNOWN' };
      }
      if (response.resultCode === 'Authorised') {
        return { outcome: 'SUCCEEDED', pspTransactionId: response.pspReference, rawResponse: response };
      }
      return {
        outcome: 'FAILED',
        pspTransactionId: response.pspReference,
        errorCode: response.refusalReasonCode,
        rawResponse: response,
      };
    } catch (error: unknown) {
      await this.circuitBreaker.recordFailure(this.provider);
      throw error;
    }
  }

  async getHealthStatus(): Promise<PSPHealthStatus> {
    const metrics = await this.circuitBreaker.getMetrics(this.provider);
    const successRate = metrics.totalRequests > 0 ? (metrics.successCount / metrics.totalRequests) * 100 : 100;

    return {
      provider: this.provider,
      circuitBreakerState: metrics.state,
      successRate: Math.round(successRate),
      avgLatencyMs: Math.round(metrics.avgLatencyMs),
      // Adyen interchange++ model — see PspFeeScheduleService's own
      // docblock for why the numbers themselves live there now.
      ...this.feeSchedule.getSchedule(this.provider),
      supportedCurrencies: [
        'USD',
        'EUR',
        'GBP',
        'AUD',
        'CAD',
        'CHF',
        'SEK',
        'NOK',
        'DKK',
        'PLN',
        'CZK',
        'HUF',
        'RON',
        'BGN',
        'HRK',
        'JPY',
        'CNY',
        'HKD',
        'SGD',
        'MYR',
        'THB',
        'IDR',
        'PHP',
        'INR',
        'ZAR',
        'AED',
        'SAR',
      ],
      supportedCountries: [
        'AT',
        'BE',
        'BG',
        'CY',
        'CZ',
        'DE',
        'DK',
        'EE',
        'ES',
        'FI',
        'FR',
        'GR',
        'HR',
        'HU',
        'IE',
        'IT',
        'LT',
        'LU',
        'LV',
        'MT',
        'NL',
        'PL',
        'PT',
        'RO',
        'SE',
        'SI',
        'SK',
        'GB',
        'US',
        'AU',
        'CA',
        'JP',
        'SG',
        'HK',
        'MY',
        'TH',
        'ID',
        'PH',
        'IN',
        'ZA',
      ],
      isAvailable: metrics.state !== 'OPEN',
    };
  }

  async isAvailable(): Promise<boolean> {
    return this.circuitBreaker.isAvailable(this.provider);
  }

  async fetchSettlementTransactions(since: Date, until: Date): Promise<PSPSettlementTransaction[]> {
    const query = new URLSearchParams({
      since: Math.floor(since.getTime() / 1000).toString(),
      // ceil rather than floor — whole-second resolution truncates `until`'s own
      // fractional second otherwise, silently excluding a real
      // transaction landing later in that same second (found live via a
      // fast e2e test's charge and its own `until = new Date()` capture
      // landing in the same second). Ceiling costs at most one extra
      // second of window, never a false negative.
      until: Math.ceil(until.getTime() / 1000).toString(),
    });
    const response = await fetch(`${this.baseUrl}/settlement-report?${query.toString()}`, {
      method: 'GET',
      headers: { 'X-API-Key': this.apiKey },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      throw new Error(`Adyen settlement-report request failed: ${response.status}`);
    }
    const body = await response.json();
    return (body.transactions || []).map((tx: { id: string; amount: number; currency: string; createdAt: string }) => ({
      pspTransactionId: tx.id,
      amount: Money.fromMinorUnits(tx.amount, tx.currency),
      settledAt: new Date(tx.createdAt),
    }));
  }

  async fetchFeeStatement(since: Date, until: Date, currency: string): Promise<PSPFeeStatement> {
    const query = new URLSearchParams({
      since: Math.floor(since.getTime() / 1000).toString(),
      // ceil — see fetchSettlementTransactions()'s comment above, same bug.
      until: Math.ceil(until.getTime() / 1000).toString(),
      currency,
    });
    const response = await fetch(`${this.baseUrl}/statement?${query.toString()}`, {
      method: 'GET',
      headers: { 'X-API-Key': this.apiKey },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      throw new Error(`Adyen statement request failed: ${response.status}`);
    }
    const body = await response.json();
    return { totalFeeMinorUnits: BigInt(body.totalFeeMinorUnits ?? 0), transactionCount: body.transactionCount ?? 0 };
  }

  async submitDisputeEvidence(pspDisputeId: string, evidence: string): Promise<PSPDisputeEvidenceResponse> {
    try {
      // Real Adyen's Disputes API (supplyDefenseDocument) lives on a
      // separate host with its own document-upload shape; this mock keeps
      // it to the same baseUrl and a single free-text field for simplicity.
      const response = await this.makeRequest('POST', `/disputes/${pspDisputeId}/defense`, { content: evidence });
      return { success: response.success === true, rawResponse: response };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, rawResponse: {}, errorMessage: msg };
    }
  }

  // Real Adyen: deliverDefenseDocument / acceptDispute-shaped endpoints for
  // responding to an open pre-arbitration case — this mock keeps it to the
  // same baseUrl and a single `decision` field for simplicity, same
  // posture as submitDisputeEvidence() above.
  async respondToPreArbitration(
    pspDisputeId: string,
    decision: 'ACCEPT' | 'DECLINE',
  ): Promise<PSPDisputeEvidenceResponse> {
    try {
      const response = await this.makeRequest('POST', `/disputes/${pspDisputeId}/prearbitration`, { decision });
      return { success: response.success === true, rawResponse: response };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, rawResponse: {}, errorMessage: msg };
    }
  }

  // Bulkhead-wrapped: acquires a permit before making the actual outbound
  // call, queuing rather than piling up unboundedly if
  // PSP_BULKHEAD_MAX_CONCURRENT Adyen calls are already in flight from
  // this pod. See the constant's docblock above.
  private async makeRequest(method: string, path: string, body: unknown, idempotencyKey?: string): Promise<any> {
    return this.bulkhead.run(() => this.makeRequestInner(method, path, body, idempotencyKey));
  }

  private async makeRequestInner(method: string, path: string, body: unknown, idempotencyKey?: string): Promise<any> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'X-API-Key': this.apiKey,
      'Content-Type': 'application/json',
    };

    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err: unknown) {
      // Same reasoning as StripePSPAdapter.makeRequest()'s equivalent catch:
      // fetch() itself threw (timeout or a lower-level network failure)
      // before any response was received — whether Adyen actually
      // processed this request is unknown rather than "no."
      throw Object.assign(
        new Error(`Adyen request failed with no response: ${err instanceof Error ? err.message : String(err)}`),
        { isAmbiguousOutcome: true },
      );
    }

    const data = await response.json();

    if (!response.ok) {
      throw Object.assign(new Error(data.message || 'Adyen API error'), {
        errorCode: data.errorCode,
        statusCode: response.status,
      });
    }

    return data;
  }
}
