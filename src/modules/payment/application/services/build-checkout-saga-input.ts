import { Money } from '../../domain/value-objects/money.vo';
import { BinInfo } from '../../domain/value-objects/bin-info.vo';
import { ChargePaymentDto } from '../dto/charge-payment.dto';
import { CheckoutSagaInput } from '../sagas/payment-checkout.saga';
import { PaymentInitiator } from '../../domain/aggregates/payment.aggregate';

/**
 * Derives `PaymentCheckoutSaga.execute()`'s input from a `ChargePaymentDto`
 * — extracted out of `PaymentController.charge()` so
 * `ChargeApprovalService.approve()` can replay the *exact* request a
 * `ChargeApproval` deferred, through the identical derivation the
 * immediate-execution path uses, rather than a second, drift-prone copy
 * of this logic. Pure and synchronous on purpose — no PSP/FX calls here,
 * so it works identically whether called seconds after the original
 * request or days later once a human approves it.
 */
export function buildCheckoutSagaInput(params: {
  paymentId: string;
  merchantId: string;
  idempotencyKey: string;
  dto: ChargePaymentDto;
  delegationId?: string;
  initiatedBy?: PaymentInitiator;
  agentPercentOfRemainingMonthlyBudget?: number;
  /** Never part of `dto` — a merchant-supplied IP would defeat the point of velocity checking. Extracted server-side from the live request by the caller (e.g. `PaymentController.charge()`'s `req.ip`); omitted entirely on `ChargeApprovalService.approve()`'s deferred-replay path. */
  clientIp?: string;
}): CheckoutSagaInput {
  const {
    paymentId,
    merchantId,
    idempotencyKey,
    dto,
    delegationId,
    initiatedBy,
    agentPercentOfRemainingMonthlyBudget,
    clientIp,
  } = params;
  const amount = Money.of(dto.amount, dto.currency);
  const splits = dto.splits?.map((s) => ({ merchantId: s.merchantId, amount: Money.of(s.amount, dto.currency) }));
  const surchargeAmount = dto.surchargeAmount !== undefined ? Money.of(dto.surchargeAmount, dto.currency) : undefined;

  let binInfo: BinInfo | undefined;
  if (dto.binInfo) {
    binInfo = new BinInfo({
      bin: dto.binInfo.bin,
      country: dto.binInfo.country,
      cardBrand: dto.binInfo.cardBrand,
      cardType: dto.binInfo.cardType,
      cardProduct: dto.binInfo.cardProduct,
      issuingBank: dto.binInfo.issuingBank,
    });
  }

  return {
    paymentId,
    idempotencyKey,
    amount,
    merchantId,
    customerId: dto.customerId,
    orderId: dto.orderId,
    description: dto.description,
    statementDescriptor: dto.statementDescriptor,
    metadata: dto.metadata,
    binInfo,
    paymentMethodId: dto.paymentMethodId,
    cardToken: dto.cardToken,
    preferredProvider: dto.preferredProvider,
    captureMethod: dto.captureMethod,
    splits,
    delegationId,
    initiatedBy,
    agentPercentOfRemainingMonthlyBudget,
    deviceFingerprintId: dto.deviceFingerprintId,
    deviceSignalMetadata: dto.deviceSignalMetadata,
    clientIp,
    surchargeAmount,
    surchargeDisclosureAcknowledged: dto.surchargeDisclosureAcknowledged,
  };
}
