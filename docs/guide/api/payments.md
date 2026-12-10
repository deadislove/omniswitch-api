# Payments API

Source: `src/modules/payment/application/controllers/payment.controller.ts`.
See [`README.md`](./README.md) for auth/HMAC/idempotency conventions used
throughout.

---

## `POST /payments/charge`

Charges a card via smart PSP routing. The one endpoint every other
money-moving feature in this system (subscriptions, proration) reuses
internally — see [`system-design.md`](../system-design.md#3-a-charge-end-to-end)
for the full internal flow.

- **Roles**: `MERCHANT`, `ADMIN`, `AGENT`
- **Guards**: HMAC + Idempotency-Key — required for every role including
  `AGENT`, which signs with its own delegation-issued signing key
  instead of the merchant's (see
  [`agentic-payments.md`](./agentic-payments.md)); `Idempotency-Key` is
  required unconditionally, for every role
- **Rate limit**: 100/min

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `amount` | number | yes | Major currency units (e.g. `99.99`) |
| `currency` | string | yes | ISO-4217, 3 chars |
| `customerId` | string | no | |
| `paymentMethodId` | string | no* | Opaque PSP reference (tokenized client-side). Never a raw card number — rejected if it looks like one. |
| `cardToken` | string | no* | Same shape as `paymentMethodId`, alternate field some PSP.js flows use |
| `orderId` | string | no | Merchant order reference |
| `description` | string | no | |
| `statementDescriptor` | string | no | Max 22 chars |
| `binInfo` | object | no | `{ bin, country, cardBrand, cardType, issuingBank? }` — feeds smart routing (3DS/EU heuristics) |
| `preferredProvider` | `'STRIPE'\|'ADYEN'\|'PAYPAL'\|'CHASE'` | no | Overrides smart routing (only Stripe/Adyen have adapters implemented). Rejected with `422` if outside the merchant's PSP entitlement — see [`merchants-and-auth.md`](./merchants-and-auth.md#patch-adminmerchantsidpsp-entitlement) |
| `metadata` | object | no | Free-form key-value pairs — stored on the payment (`GET /payments/:id` echoes it back) and forwarded to the PSP's own metadata concept (Stripe `metadata[<key>]`, Adyen `metadata`); reserved keys the PSP adapters use internally (e.g. `payment_id`/`merchant_id`) can't be overwritten |
| `category` | string | no | Only enforced for an `AGENT` caller against its delegation's `allowedCategories` — ignored otherwise |
| `captureMethod` | `'automatic'\|'manual'` | no | `'manual'` authorizes without capturing; default `'automatic'` |
| `presentmentCurrency` | string | no | Purely informational display conversion — never changes what's charged |
| `splits` | array | no | `[{ merchantId, amount }]` — marketplace splits, see [`marketplace.md`](./marketplace.md). Requires `captureMethod: 'automatic'`. |
| `deviceFingerprintId` | string | no | Opaque device-fingerprint ID computed by the checkout page's own script (never raw browser signal data) — feeds the velocity/device-consistency checks folded into `riskScore` below. See [`risk-and-reserves.md`](./risk-and-reserves.md#per-charge-fraud-signal-scoring). |
| `deviceSignalMetadata` | object | no | Optional raw signal metadata (e.g. `navigator.webdriver`, user agent) the checkout page may send alongside `deviceFingerprintId`, used only by the self-hosted device-consistency adapter — ignored otherwise. |
| `surchargeAmount` | number | no | Consumer-facing card-fee add-on, on top of `amount`, same currency. Requires `surchargeDisclosureAcknowledged: true` and `captureMethod: 'automatic'` — rejected otherwise. Validated against a per-PSP cap and a banned-region list before the PSP is ever called — see [`ledger-and-settlement.md`'s Surcharge section](../../business-domain/ledger-and-settlement.md#surcharge). |
| `surchargeDisclosureAcknowledged` | boolean | no* | Attestation that surcharge disclosure was shown to the cardholder — this API has no checkout UI to verify disclosure content against, so this only records the caller's attestation. Required (`true`) whenever `surchargeAmount` is set. |

\* At least one of `paymentMethodId`/`cardToken` is expected in practice
(routing/PSP calls need something to charge against).

**Response `201`**

```json
{
  "paymentId": "pay_abc123",
  "status": "SUCCEEDED",
  "pspTransactionId": "pi_stripe_abc123",
  "pspProvider": "STRIPE",
  "actionUrl": null,
  "requiresAction": false,
  "riskScore": 25,
  "usedFallback": false,
  "estimatedFee": { "amount": 2.9, "currency": "USD" },
  "surchargeAmount": null,
  "presentmentAmount": null,
  "presentmentCurrency": null,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

`status` is one of `SUCCEEDED`, `REQUIRES_ACTION` (3DS challenge —
`actionUrl` is set, resolved later via webhook), `REQUIRES_CAPTURE`
(manual capture), `FAILED`, or `AMBIGUOUS` (the PSP call itself timed
out or every configured PSP failed — genuinely unknown whether the
card was charged, which is a different thing entirely from a decline;
see
[`risk-and-reserves.md`](./risk-and-reserves.md) for how this gets
resolved).

`riskScore` now also folds in velocity (same device/IP/merchant seen
too often in a short window) and device-consistency signals when
`deviceFingerprintId` is supplied — recorded for visibility, same as
before — it informs rather than blocks or re-routes the charge itself. Which
specific rule fired (e.g. `DEVICE_VELOCITY_FIVEMIN_HIGH`) is persisted
but not yet surfaced on this response — currently only queryable
directly, with no documented endpoint for it yet. See
[`risk-and-reserves.md`](./risk-and-reserves.md#per-charge-fraud-signal-scoring)
for the full signal design.

An `AGENT` charge above its delegation's `requireApprovalAboveAmount`
returns a different, minimal shape instead —
`{ paymentId, status: "PENDING_APPROVAL", requiresAction: false,
usedFallback: false, approvalId, createdAt }`, with no PSP call made
yet. See [`agentic-payments.md`](./agentic-payments.md) for the
approve/deny flow that resolves it.

**Errors**: `400` missing `Idempotency-Key`; `403` an `AGENT`'s
delegation has been revoked; `409` `splits` combined with
`captureMethod: 'manual'`, or `surchargeAmount` combined with
`captureMethod: 'manual'` (`SURCHARGE_REQUIRES_AUTOMATIC_CAPTURE`);
`422` a raw-card-number-shaped reference, request validation failure,
an invalid split recipient, `preferredProvider` names a PSP outside
the merchant's PSP entitlement (`PREFERRED_PROVIDER_NOT_ENTITLED` —
see [`merchants-and-auth.md`](./merchants-and-auth.md#patch-adminmerchantsidpsp-entitlement)),
a surcharge with no disclosure attestation
(`SURCHARGE_DISCLOSURE_NOT_ACKNOWLEDGED`), in a banned region
(`SURCHARGE_BANNED_REGION`), or exceeding the effective cap
(`SURCHARGE_EXCEEDS_CAP` — see
[`ledger-and-settlement.md`'s Surcharge section](../../business-domain/ledger-and-settlement.md#surcharge)),
or (`AGENT` only) a spend-policy violation
(`DELEGATION_PER_TRANSACTION_LIMIT_EXCEEDED`,
`DELEGATION_MONTHLY_LIMIT_EXCEEDED`, `DELEGATION_CATEGORY_NOT_ALLOWED`,
`DELEGATION_CURRENCY_MISMATCH`).

## `GET /payments/:id/status/stream` (SSE)

Server-Sent Events stream of real-time status updates for one payment —
useful for a frontend polling a 3DS challenge's resolution.

- **Roles**: `MERCHANT`, `ADMIN`, `READONLY`
- Emits `payment.status.changed`/`payment.charged`/`payment.failed`/
  `payment.refunded`/`payment.requires_action` events plus a 30-second
  heartbeat; closes automatically on a terminal event.
- **Errors**: `404` payment not found (checked before the stream opens).

## `GET /payments/:id`

Full payment detail, including refund/capture history, and the exact
`metadata`/`statementDescriptor` sent at charge time (echoed back
rather than re-derived) — see `PaymentDetailResponseDto`. `surchargeAmount`
is included if the charge carried one — see
[`ledger-and-settlement.md`'s Surcharge section](../../business-domain/ledger-and-settlement.md#surcharge).

- **Roles**: `MERCHANT`, `ADMIN`, `READONLY`
- **Errors**: `403` belongs to a different merchant; `404` not found.

## `POST /payments/:id/refund`

Full or partial refund of a `SUCCEEDED`/`PARTIALLY_REFUNDED` payment.

- **Roles**: `MERCHANT`, `ADMIN`
- **Guards**: HMAC + Idempotency-Key

**Request body**: `{ amount?: number, reason?: string }` — omit `amount`
for a full refund of the remaining refundable balance.

**Response `200`**: `{ paymentId, status, totalRefunded, remainingRefundable, currency, refunds: [...] }`

**Errors**: `400` missing Idempotency-Key; `403` wrong merchant; `404`
not found; `409` amount exceeds remaining refundable balance, payment
isn't in a refundable status, or `CONCURRENT_MODIFICATION` (another
refund/capture on this same payment committed first — retry the read
and decide again); `422` PSP declined the refund.

## `POST /payments/:id/capture`

Captures funds previously authorized with `captureMethod: 'manual'`.
Multiple partial captures against the same authorization are allowed as
long as they don't exceed the original amount.

- **Roles**: `MERCHANT`, `ADMIN`
- **Guards**: HMAC + Idempotency-Key

**Request body**: `{ amount?: number }` — omit for a full capture of the
remaining authorized amount.

**Response `200`**: `{ paymentId, status, pspTransactionId, amount, totalCaptured, remainingCapturable, currency, captures: [...] }`

**Errors**: `400` missing Idempotency-Key; `403` wrong merchant; `404`
not found; `409` not `REQUIRES_CAPTURE`/`PARTIALLY_CAPTURED`, amount
exceeds the remaining authorized amount, or `CONCURRENT_MODIFICATION`
(another capture/refund on this same payment committed first — retry
the read and decide again); `422` PSP declined the capture.

## `POST /payments/:id/cancel`

Cancels a payment before capture. Idempotent — a repeat call against an
already-`CANCELLED` payment still returns `200`.

- **Roles**: `MERCHANT`, `ADMIN`
- **Guards**: HMAC + Idempotency-Key

**Response `200`**: `{ paymentId, status }`

**Errors**: `400` missing Idempotency-Key; `403` wrong merchant; `404`
not found; `409` not in a cancellable status (e.g. already captured);
`422` PSP declined the cancellation.

## `POST /payments/bulk-upload`

`multipart/form-data` CSV upload (field name `file`, max 10MB) for batch
payment processing. Rows are parsed and **queued** rather than charged
synchronously — a `201` means parsing succeeded, with no claim that
every row's payment succeeded too.

- **Roles**: `MERCHANT`, `ADMIN`
- CSV columns: `amount`, `currency` (defaults `USD`), `order_id`,
  `idempotency_key` (optional, generated if omitted).

**Response `201`**: `{ totalRows, queued, failed, payments: [...], errors: [...] (first 10), batchId, processedAt }`

**Errors**: `400` no file attached.

## `GET /payments/routing/health`

Live PSP routing health — circuit breaker state, success rate, average
latency per provider (the same data `/metrics`'s `omniswitch_psp_*`
gauges expose, here as a JSON snapshot for a human/dashboard rather than
Prometheus).

- **Roles**: `ADMIN`, `OPERATOR`

## `POST /payments/routing/circuit-breaker/:provider/reset`

Operator escape hatch — forces a PSP's circuit breaker back to `CLOSED`,
bypassing the normal automated recovery flow. No other way to intervene
short of reaching into Redis directly if automated recovery isn't
behaving as expected.

- **Roles**: `ADMIN`, `OPERATOR`
- **Response `200`**: the same per-provider shape `GET
  /payments/routing/health` returns, for just this provider, reflecting
  the reset.
- **Errors**: `400` unknown provider (`UNKNOWN_PSP_PROVIDER`).
