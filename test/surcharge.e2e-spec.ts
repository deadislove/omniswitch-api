import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp } from './utils/test-app';
import { seedMerchant, login, uniqueId, SeededMerchant } from './utils/seed';
import { signHmacRequest } from './utils/signing';
import { PaymentEntity } from '../src/modules/payment/adapters/persistence/entities/payment.entity';
import { LedgerOutboxEntity } from '../src/modules/payment/adapters/persistence/entities/ledger-outbox.entity';

const US_BIN = { bin: '424242', country: 'US', cardBrand: 'VISA', cardType: 'CREDIT' };
// CA, not GB — GB is in BinInfo.isEuropean()'s PSD2 set, which can route
// into a real 3DS REQUIRES_ACTION challenge independent of surcharge
// logic; CA isn't, so this stays a clean "surcharge allowed" case.
const CA_BIN = { bin: '424242', country: 'CA', cardBrand: 'VISA', cardType: 'CREDIT' };

/**
 * Surcharge — exercised through the real charge path
 * (PaymentCheckoutSaga), same "assert against the persisted entity/ledger"
 * pattern as marketplace-splits.e2e-spec.ts and
 * interchange-qualification.e2e-spec.ts. No SURCHARGE_* env vars are set
 * for this describe block, so the effective caps are whatever
 * `SurchargeConfigService`'s defaults derive from `PspFeeScheduleService`
 * for this test environment (.env.local: no STRIPE_FEE_PERCENTAGE/
 * ADYEN_FEE_PERCENTAGE override, so STRIPE=2.9%=290bps, ADYEN=0.3%=30bps).
 */
describe('Surcharge (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  function signedRequest(m: SeededMerchant, t: string, method: 'post', path: string, body: object) {
    const bodyStr = JSON.stringify(body);
    const { signature, timestamp } = signHmacRequest(m.hmacSecret, method, path, bodyStr);
    return request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${t}`)
      .set('Idempotency-Key', randomUUID())
      .set('X-Signature', signature)
      .set('X-Timestamp', timestamp)
      .set('X-Merchant-Id', m.merchantId)
      .set('Content-Type', 'application/json')
      .send(body);
  }

  async function findOneOnMaster<T extends object>(entityClass: new () => T, where: object): Promise<T | null> {
    const queryRunner = dataSource.createQueryRunner('master');
    try {
      return await queryRunner.manager.findOne(entityClass, { where });
    } finally {
      await queryRunner.release();
    }
  }

  async function ledgerEntries(paymentId: string): Promise<any[]> {
    const event = await findOneOnMaster(LedgerOutboxEntity, { paymentId });
    return (event?.entries as any[]) ?? [];
  }

  it('a surcharge within the effective cap succeeds, books separately from platformFee, and is echoed in the response', async () => {
    // Default merchant: both STRIPE and ADYEN entitled — effective cap is
    // the conservative minimum, ADYEN's 30bps (0.3%) of $100 = $0.30.
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-ok') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      surchargeAmount: 0.25,
      surchargeDisclosureAcknowledged: true,
    }).expect(201);

    expect(res.body.status).toBe('SUCCEEDED');
    expect(res.body.surchargeAmount).toBe(0.25);

    const payment = await findOneOnMaster(PaymentEntity, { id: res.body.paymentId });
    expect(payment?.surchargeAmountMinorUnits).toBe('25');
    expect(payment?.surchargeDisclosureAcknowledged).toBe(true);
    // Base amount itself is unaffected by the surcharge — platformFee
    // (and therefore the base amount it's computed from) stays independent.
    expect(payment?.amountMinorUnits).toBe('10000');

    const entries = await ledgerEntries(res.body.paymentId);
    const debit = entries.find((e) => e.accountType === 'PSP_SETTLEMENT');
    const fee = entries.find((e) => e.accountType === 'FEE');
    const merchantCredits = entries.filter((e) => e.accountType === 'MERCHANT');
    const surchargeCredit = entries.find((e) => e.description?.startsWith('Surcharge'));

    // PSP_SETTLEMENT debit is the *total* actually charged to the card: $100 + $0.25 = $100.25.
    expect(debit.amountMinorUnits).toBe('10025');
    // platformFee stays 1.5% of the base $100 only ($1.50) — never touches the surcharge.
    expect(fee.amountMinorUnits).toBe('150');
    expect(surchargeCredit).toBeTruthy();
    expect(surchargeCredit.accountType).toBe('MERCHANT');
    expect(surchargeCredit.accountId).toBe(merchant.merchantId);
    expect(surchargeCredit.amountMinorUnits).toBe('25');

    // Double-entry still balances: PSP_SETTLEMENT debit == sum of all credits.
    const creditTotal = merchantCredits.reduce((sum, e) => sum + BigInt(e.amountMinorUnits), 0n) + BigInt(fee.amountMinorUnits);
    expect(creditTotal.toString()).toBe(debit.amountMinorUnits);

    const getRes = await request(app.getHttpServer())
      .get(`/api/v1/payments/${res.body.paymentId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Merchant-Id', merchant.merchantId)
      .expect(200);
    expect(getRes.body.surchargeAmount).toBe(0.25);
  });

  it('rejects a surcharge with no disclosure acknowledgment, regardless of amount, marks the payment FAILED, and writes no ledger entry', async () => {
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-nodisclosure') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    // Built by hand (not via the shared signedRequest helper) so the
    // idempotency key is known here — a 422 body carries no paymentId to
    // look the row up by afterward.
    const idempotencyKey = randomUUID();
    const body = {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      surchargeAmount: 0.1,
      // surchargeDisclosureAcknowledged omitted
    };
    const bodyStr = JSON.stringify(body);
    const { signature, timestamp } = signHmacRequest(merchant.hmacSecret, 'post', '/api/v1/payments/charge', bodyStr);

    const res = await request(app.getHttpServer())
      .post('/api/v1/payments/charge')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', idempotencyKey)
      .set('X-Signature', signature)
      .set('X-Timestamp', timestamp)
      .set('X-Merchant-Id', merchant.merchantId)
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(422);

    expect(res.body.code).toBe('SURCHARGE_DISCLOSURE_NOT_ACKNOWLEDGED');

    const payment = await findOneOnMaster(PaymentEntity, { idempotencyKey });
    expect(payment).toBeTruthy();
    expect(payment?.status).toBe('FAILED');
    expect(payment?.failureCode).toBe('SURCHARGE_DISCLOSURE_NOT_ACKNOWLEDGED');

    const entries = await ledgerEntries(payment!.id);
    expect(entries).toEqual([]);
  });

  it('rejects a surcharge above the effective cap', async () => {
    // Effective cap here is still ADYEN's 30bps = $0.30 on a $100 charge.
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-overcap') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      surchargeAmount: 2.99,
      surchargeDisclosureAcknowledged: true,
    }).expect(422);

    expect(res.body.code).toBe('SURCHARGE_EXCEEDS_CAP');
  });

  it('the effective cap widens when the merchant is only entitled to a PSP with a higher configured cap', async () => {
    // Merchant entitled to STRIPE only: effective cap is STRIPE's own
    // 290bps (2.9%) = $2.90 on $100 — the same $2.99 surcharge that fails
    // for a dual-PSP merchant above should still fail here (just barely
    // over $2.90), but $2.50 should now succeed where it would also have
    // succeeded against the dual-PSP $0.30 cap... use an amount that only
    // clears the *wider* cap to prove the entitlement-based minimum is
    // actually being applied, not a coincidence.
    const merchant = await seedMerchant(app, {
      merchantId: uniqueId('surcharge-stripe-only'),
      enabledPspProviders: ['STRIPE'],
    });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      surchargeAmount: 2.5,
      surchargeDisclosureAcknowledged: true,
    }).expect(201);

    expect(res.body.status).toBe('SUCCEEDED');
    expect(res.body.surchargeAmount).toBe(2.5);
  });

  it('rejects a surcharge combined with manual capture before the saga ever runs (409, same posture as splits)', async () => {
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-manual') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      captureMethod: 'manual',
      surchargeAmount: 0.1,
      surchargeDisclosureAcknowledged: true,
    }).expect(409);

    expect(res.body.code).toBe('SURCHARGE_REQUIRES_AUTOMATIC_CAPTURE');
  });

  it('a charge with no surchargeAmount is entirely unaffected (existing behavior preserved)', async () => {
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-none') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
    }).expect(201);

    expect(res.body.status).toBe('SUCCEEDED');
    expect(res.body.surchargeAmount).toBeUndefined();

    const entries = await ledgerEntries(res.body.paymentId);
    expect(entries.some((e) => e.description?.startsWith('Surcharge'))).toBe(false);
    const debit = entries.find((e) => e.accountType === 'PSP_SETTLEMENT');
    expect(debit.amountMinorUnits).toBe('10000');
  });
});

/**
 * Banned-region rejection needs its own app instance: `SurchargeConfigService`
 * reads `SURCHARGE_BANNED_REGIONS` once, at construction time, from
 * `ConfigService` — so the env var has to be set *before*
 * `createTestApp()` compiles a fresh `AppModule`, not mutated afterward on
 * a running app. Isolated into its own describe block (own app, own
 * beforeAll/afterAll) so this doesn't leak into the describe block above.
 */
describe('Surcharge — banned region (e2e, dedicated app with SURCHARGE_BANNED_REGIONS set)', () => {
  let app: INestApplication;
  const originalBannedRegions = process.env.SURCHARGE_BANNED_REGIONS;

  beforeAll(async () => {
    process.env.SURCHARGE_BANNED_REGIONS = 'US';
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    if (originalBannedRegions === undefined) {
      delete process.env.SURCHARGE_BANNED_REGIONS;
    } else {
      process.env.SURCHARGE_BANNED_REGIONS = originalBannedRegions;
    }
  });

  function signedRequest(m: SeededMerchant, t: string, method: 'post', path: string, body: object) {
    const bodyStr = JSON.stringify(body);
    const { signature, timestamp } = signHmacRequest(m.hmacSecret, method, path, bodyStr);
    return request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${t}`)
      .set('Idempotency-Key', randomUUID())
      .set('X-Signature', signature)
      .set('X-Timestamp', timestamp)
      .set('X-Merchant-Id', m.merchantId)
      .set('Content-Type', 'application/json')
      .send(body);
  }

  it('rejects a surcharge whose card-issuing country is banned', async () => {
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-banned-us') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: US_BIN,
      surchargeAmount: 0.1,
      surchargeDisclosureAcknowledged: true,
    }).expect(422);

    expect(res.body.code).toBe('SURCHARGE_BANNED_REGION');
  });

  it('a non-banned card-issuing country is unaffected by the US-specific ban', async () => {
    const merchant = await seedMerchant(app, { merchantId: uniqueId('surcharge-notbanned-gb') });
    const token = await login(app, merchant.apiKeyId, merchant.apiKeySecret);

    const res = await signedRequest(merchant, token, 'post', '/api/v1/payments/charge', {
      amount: 100,
      currency: 'USD',
      paymentMethodId: 'pm_card_visa',
      orderId: uniqueId('order'),
      preferredProvider: 'STRIPE',
      binInfo: CA_BIN,
      surchargeAmount: 0.1,
      surchargeDisclosureAcknowledged: true,
    }).expect(201);

    expect(res.body.status).toBe('SUCCEEDED');
  });
});
