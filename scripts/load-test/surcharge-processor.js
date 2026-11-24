'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Same signing scheme as processor.js's signCharge — see that file's own
// comment for why.
function signRequest(method, reqPath, bodyStr, hmacSecret) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signedPayload = `${timestamp}.${method}.${reqPath}.${bodyStr}`;
  const signature = crypto.createHmac('sha256', hmacSecret).update(signedPayload).digest('hex');
  return { signature, timestamp };
}

let merchants = [];
try {
  merchants = JSON.parse(fs.readFileSync(path.join(__dirname, '.merchants.json'), 'utf8'));
} catch (e) {
  merchants = [
    {
      merchantId: process.env.LOAD_TEST_MERCHANT_ID,
      hmacSecret: process.env.LOAD_TEST_HMAC_SECRET,
      jwt: process.env.LOAD_TEST_JWT,
    },
  ];
}

function pickMerchant() {
  return merchants[Math.floor(Math.random() * merchants.length)];
}

function chargeBody(withSurcharge) {
  const amount = Number((Math.random() * 490 + 10).toFixed(2));
  const body = {
    amount,
    currency: 'USD',
    paymentMethodId: 'pm_card_visa',
    orderId: 'loadtest_' + crypto.randomUUID(),
    binInfo: { bin: '424242', country: 'US', cardBrand: 'VISA', cardType: 'CREDIT' },
  };
  if (withSurcharge) {
    // 10bps of the base amount — comfortably under even the tightest
    // SurchargeConfigService default (ADYEN's 30bps in this stack's
    // .env.local), so this measures the validation path's own cost, not
    // the rejection path's.
    body.surchargeAmount = Number((amount * 0.001).toFixed(2)) || 0.01;
    body.surchargeDisclosureAcknowledged = true;
  }
  return body;
}

function signChargeWithSurcharge(requestParams, context, ee, next) {
  const merchant = pickMerchant();
  context.vars.__merchant = merchant;
  const body = chargeBody(true);
  const bodyStr = JSON.stringify(body);
  const { signature, timestamp } = signRequest('POST', '/api/v1/payments/charge', bodyStr, merchant.hmacSecret);
  requestParams.headers = {
    ...requestParams.headers,
    Authorization: `Bearer ${merchant.jwt}`,
    'Idempotency-Key': crypto.randomUUID(),
    'X-Signature': signature,
    'X-Timestamp': timestamp,
    'X-Merchant-Id': merchant.merchantId,
    'Content-Type': 'application/json',
  };
  requestParams.json = body;
  return next();
}

function signChargeWithoutSurcharge(requestParams, context, ee, next) {
  const merchant = pickMerchant();
  context.vars.__merchant = merchant;
  const body = chargeBody(false);
  const bodyStr = JSON.stringify(body);
  const { signature, timestamp } = signRequest('POST', '/api/v1/payments/charge', bodyStr, merchant.hmacSecret);
  requestParams.headers = {
    ...requestParams.headers,
    Authorization: `Bearer ${merchant.jwt}`,
    'Idempotency-Key': crypto.randomUUID(),
    'X-Signature': signature,
    'X-Timestamp': timestamp,
    'X-Merchant-Id': merchant.merchantId,
    'Content-Type': 'application/json',
  };
  requestParams.json = body;
  return next();
}

module.exports = { signChargeWithSurcharge, signChargeWithoutSurcharge };
