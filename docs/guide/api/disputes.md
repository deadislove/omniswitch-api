# Disputes API

Source: `dispute-admin.controller.ts`. Read
[`business-domain-guide.md`](../business-domain-guide.md#8-disputes--chargebacks)
first.

There is **no endpoint to create a dispute** — a `Dispute` only ever
originates from a PSP webhook (`charge.dispute.created` / Adyen's
`NOTIFICATION_OF_CHARGEBACK`), matching reality: a chargeback is
initiated by the cardholder's bank rather than by this system. See
[`webhooks.md`](./webhooks.md).

Every new dispute is auto-classified `ACCEPT`/`CONTEST`/`MANUAL_REVIEW`
by amount and reason code the moment it's created — `CONTEST` already
auto-submitted templated evidence to the PSP by the time you'd see it
via these endpoints. The amount threshold and reason-code set both now
depend on the charging merchant's current risk tier (`LOW`/`MEDIUM`/`HIGH`
— see [`business-domain-guide.md`](../business-domain-guide.md#8-disputes--chargebacks));
`merchantRiskTierAtDecision` on the response is an audit-only snapshot of
which tier was actually in effect when this decision was made.

- **Roles** (all endpoints below): `ADMIN`, `OPERATOR`

## `GET /admin/disputes`

List, optionally filtered by `merchantId` and/or `status`
(`NEEDS_RESPONSE`/`UNDER_REVIEW`/`PRE_ARBITRATION`/`ARBITRATION`/`WON`/`LOST`).
`PRE_ARBITRATION`/`ARBITRATION` are reachable **only for `pspProvider:
"ADYEN"`** — confirmed against Stripe's own API docs that Stripe's
dispute lifecycle has no equivalent stage, enforced in the domain layer
rather than just documented here.

## `GET /admin/disputes/:id`

- **Errors**: `404` not found (`DISPUTE_NOT_FOUND`).

**`DisputeSummaryDto` shape**:

```json
{
  "id": "a1b2c3d4-...",
  "paymentId": "pay_abc123",
  "merchantId": "merchant_acme_corp",
  "pspProvider": "STRIPE",
  "pspDisputeId": "dp_stripe_abc123",
  "amount": 99.99,
  "currency": "USD",
  "reason": "product_not_received",
  "status": "UNDER_REVIEW",
  "respondBy": "2026-01-08T00:00:00.000Z",
  "evidence": "Tracking number 1Z999 shows delivery confirmed...",
  "autoDecision": "CONTEST",
  "evidenceGuidance": "...",
  "delegationId": null,
  "initiatedBy": "human",
  "merchantRiskTierAtDecision": "MEDIUM",
  "enhancedEligibilityTypes": null,
  "structuredEvidence": null,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

`enhancedEligibilityTypes` is Stripe's own `enhanced_eligibility_types`
from `charge.dispute.created` (e.g. `["visa_compelling_evidence_3"]`) —
always `null` for an Adyen dispute, which has no equivalent field.
`structuredEvidence` is populated only if `POST :id/structured-evidence`
below was used instead of the free-text `:id/evidence` — the two are
mutually exclusive on the same dispute.

`delegationId`/`initiatedBy` are snapshotted from the disputed charge
at dispute-creation time — data capture only, this system doesn't
decide liability based on whether a charge was agent-initiated.
`merchantRiskTierAtDecision` is likewise a snapshot, of the charging
merchant's risk tier at the exact moment `autoDecision` was computed —
a static snapshot rather than a live join; `null` means the merchant had no evaluable
tier at that moment (treated the same as `MEDIUM` for the decision
itself).

`autoDecision` is advisory for `ACCEPT`/`MANUAL_REVIEW` (there's no PSP
"accept" action to call — an `ACCEPT`ed dispute is simply left
untouched); `CONTEST` means evidence was already, actually submitted.
`evidenceGuidance` is reason-code-specific guidance on what actually
wins this kind of dispute, shown regardless of `autoDecision` — useful
even when overriding a `MANUAL_REVIEW` recommendation by hand.

## `POST /admin/disputes/:id/evidence`

Submit evidence to contest a `NEEDS_RESPONSE` dispute (representment) —
calls the PSP for real.

- **Body**: `{ evidence: string }` (1–5000 chars)
- **Response `200`**: `DisputeSummaryDto`, now `UNDER_REVIEW`
- **Errors**: `404` not found (`DISPUTE_NOT_FOUND`); `409` dispute isn't
  `NEEDS_RESPONSE` (`DISPUTE_NOT_RESPONDABLE` — already
  `CONTEST`-auto-submitted, or already resolved); `422` PSP declined the
  evidence submission (`EVIDENCE_SUBMISSION_FAILED`).

## `POST /admin/disputes/:id/structured-evidence`

Alternative to `:id/evidence` for Visa's Compelling Evidence 3.0
(CE3.0) — the one evidence category this system can mostly assemble
from its own transaction history rather than needing anything new from
the merchant. Same `NEEDS_RESPONSE`-only/calls-the-PSP-for-real
semantics as `:id/evidence` above.

- **Body**:

```json
{
  "priorUndisputedPaymentIds": ["pay_abc123", "pay_def456"],
  "matchedCriteria": [
    { "type": "DEVICE_FINGERPRINT", "value": "fp_9f8a7b6c" },
    { "type": "IP", "value": "203.0.113.5" }
  ],
  "transactionDates": ["2026-07-01T00:00:00.000Z", "2026-08-15T00:00:00.000Z"],
  "deliveryProof": "...",
  "deviceIpMatch": "...",
  "freeText": "..."
}
```

`priorUndisputedPaymentIds`/`matchedCriteria` both need **at least 2**
entries, and at least one `matchedCriteria` entry must be type
`ACCOUNT_ID` or `DEVICE_FINGERPRINT` (not just an order-level
coincidence like a shared IP alone) — this is Visa's actual CE3.0
eligibility bar rather than an arbitrary validation rule. `type` is one of
`ACCOUNT_ID`/`DEVICE_FINGERPRINT`/`IP`/`SHIPPING_ADDRESS`/`EMAIL`/`PHONE`.

- **Response `200`**: `DisputeSummaryDto`, now `UNDER_REVIEW`,
  `structuredEvidence` populated
- **Errors**: same as `:id/evidence` above

## `POST /admin/disputes/:id/pre-arbitration`

Decides an open `PRE_ARBITRATION` case — **ADYEN disputes only**. The
auto-decision policy already acts on this automatically when
confident (see
[`../business-domain/disputes.md#pre-arbitration-adyen-only`](../../business-domain/disputes.md#pre-arbitration-adyen-only));
this endpoint is for the cases it leaves at `MANUAL_REVIEW`.

- **Body**: `{ decision: "ACCEPT" | "DECLINE" }` — `ACCEPT` concedes
  the loss immediately (`LOST`, no further cost); `DECLINE` escalates
  to scheme arbitration (`ARBITRATION`, commits to a filing fee —
  resolves to `WON`/`LOST` later via the normal resolution webhook)
- **Response `200`**: `DisputeSummaryDto`
- **Errors**: `404` not found (`DISPUTE_NOT_FOUND`); `409` dispute
  isn't `PRE_ARBITRATION` (`DISPUTE_NOT_IN_PRE_ARBITRATION`); `422` PSP
  declined the response (`PRE_ARBITRATION_RESPONSE_FAILED`)

## Resolution

`WON`/`LOST` arrive via webhook rather than an API call — see
[`webhooks.md`](./webhooks.md). A `LOST` dispute claws funds back
through the same ledger path a refund uses, and (if the merchant is
auto-managed) feeds `RiskTieringService`'s trailing lost-dispute-rate
calculation — see [`risk-and-reserves.md`](./risk-and-reserves.md).
