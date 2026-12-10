# Platform Operations API

Source: `outbox-admin.controller.ts`, `reconciliation-admin.controller.ts`,
`legal-hold-admin.controller.ts`, `ambiguous-payment-admin.controller.ts`,
`psp-operational-config-admin.controller.ts`, `health.controller.ts`,
`metrics.controller.ts`. These endpoints exist for operators and
infrastructure, rather than for merchants integrating with the API.

---

## PSP operational config (`/admin/psp-operational-config`)

A registry for PSP account-level operational/business configuration
arranged outside this platform's own code — e.g. Adyen's Real Time
Account Updater, enabled by asking Adyen's support team rather than
calling an API (see
[`../../business-domain/subscriptions.md`](../../business-domain/subscriptions.md#card-account-updater-visa-vau--mastercard-abu--why-dunning-doesnt-need-to-change)),
or Visa/Mastercard surcharge program registration (see
[`../../business-domain/ledger-and-settlement.md`](../../business-domain/ledger-and-settlement.md#surcharge),
`feature=SURCHARGE_PROGRAM_REGISTRATION`). Before this existed, that
kind of state had nowhere to live except tribal knowledge (an email
thread, a support ticket). `PSPProvider` already reserves
`PAYPAL`/`CHASE` for PSPs with no adapter yet, so this is built as a
general-purpose registry rather than a one-off special case for Adyen
Account Updater.

- **Roles**: `ADMIN`, `OPERATOR`
- Composite key: `(pspProvider, feature)` — a single PSP can
  accumulate more than one operational item to track over time
  (Account Updater today, something else tomorrow).

### `GET /admin/psp-operational-config`

List every record, optionally filtered by `?pspProvider=`.

**Shape**: `{ pspProvider, feature, status, contactReference?, notes?, lastVerifiedAt?, updatedBy?, createdAt, updatedAt }[]`
— `status` is one of `NOT_REQUESTED` / `REQUESTED` / `ENABLED` / `DISABLED`.

### `PATCH /admin/psp-operational-config/:pspProvider/:feature`

Upsert semantics — creates the record if this `(pspProvider, feature)`
pair doesn't exist yet, otherwise updates it. This is free-form editing
rather than a state machine: there's no invalid-transition concept (an
operator correcting a mistaken `ENABLED` back to `REQUESTED` is a normal,
legitimate edit). `updatedBy` is derived from the caller's own merchant
id, never accepted in the body.

**Body**: `{ status?, contactReference?, notes?, lastVerifiedAt? }` — all optional; omitted fields are left unchanged.

**Response `200`**: the full updated record, same shape as the list endpoint.

---

## Ledger outbox recovery (`/admin/outbox`)

See [`system-design.md`](../system-design.md#4-other-core-flows-worth-knowing-before-you-touch-them)
for the Outbox pattern this recovers from. A publish failure is
deliberately **terminal** (`FAILED`, never auto-retried) — these
endpoints are how an operator brings a dead-lettered event back to life
after investigating why it failed.

- **Roles**: `ADMIN`, `OPERATOR`

### `GET /admin/outbox/failed`

List dead-lettered events awaiting review. Optional `?limit=`.

**Shape**: `{ id, paymentId, eventType, status, retryCount, lastError?, createdAt, processedAt? }`

### `POST /admin/outbox/:id/retry`

Resets a `FAILED` event back to `PENDING` so the relay (every 10s)
retries it on its next tick.

**Response `200`**: `{ id, status: "PENDING" }`

- **Errors**: `404` not found; `409` not currently `FAILED` (lost a race
  with another retry, or already moved on).

---

## Reconciliation (`/admin/reconciliation`)

The ledger/settlement safety net unit and e2e tests structurally can't
provide — diffs this system's own ledger against each PSP's settlement
report for a time window. See
[`../../technical/reconciliation.md`](../../technical/reconciliation.md) for
the mechanism and a real timezone bug it once surfaced.

- **Roles**: `ADMIN`, `OPERATOR`

### `GET /admin/reconciliation/runs`

List recent runs, optionally filtered by `?pspProvider=STRIPE|ADYEN` and
`?limit=`.

- **Errors**: `400` unknown `pspProvider`.

### `POST /admin/reconciliation/run`

Triggers a run on demand.

**Body**: `{ pspProvider: 'STRIPE'|'ADYEN', since?: ISO-8601, until?: ISO-8601 }`
— defaults to the last hour if `since`/`until` are omitted.

**`ReconciliationRunSummaryDto` shape**:

```json
{
  "id": "a1b2c3d4-...",
  "pspProvider": "STRIPE",
  "windowStart": "2026-01-01T00:00:00.000Z",
  "windowEnd": "2026-01-01T01:00:00.000Z",
  "transactionsChecked": 42,
  "status": "CLEAN",
  "mismatchCount": 0,
  "mismatches": [],
  "ranAt": "2026-01-01T01:00:05.000Z"
}
```

A mismatch is one of `MISSING_AT_PSP` (we have it, the PSP doesn't),
`AMOUNT_MISMATCH` (both have it, amounts disagree), or `UNKNOWN_AT_PSP`
(the PSP has a transaction we don't).

---

## Legal hold (`/admin/payments/:id/legal-hold`)

Blocks a payment from the data-retention pipeline — see
[`../../compliance/data-retention.md`](../../compliance/data-retention.md#legal-hold)
for the full design (why it's a single boolean with no audit trail, and
why placing a hold on an archived payment restores it to the live
table). Both the archiving job and the deletion job exclude a
`legal_hold = true` payment regardless of its age, status, or dispute
state.

- **Roles**: `ADMIN`, `OPERATOR`

### `POST /admin/payments/:id/legal-hold`

Places a hold. If the payment is currently archived
(`archive.payments`), this restores it to the live `payments` table as
part of placing the hold — a record under active legal/regulatory
scrutiny needs to be reachable through the normal payment query path
instead of sitting in cold storage.

**Response `200`**: `{ id, legalHold: true, location: "live" | "restored-from-archive" }`

- **Errors**: `404` payment not found in either `payments` or `archive.payments`.

### `DELETE /admin/payments/:id/legal-hold`

Releases a hold. Only ever operates on the live table — a held payment
is always live (`POST` guarantees that). The payment simply becomes
archive-eligible again the next time the archiving job runs, once its
age/status/dispute conditions are otherwise met; there's no separate
"re-archive" step.

**Response `200`**: `{ id, legalHold: false, location: "live" }`

- **Errors**: `404` payment not currently in the live `payments` table.

---

## Ambiguous payment resolution (`/admin/payments/ambiguous`, `/admin/payments/:id/resolve-ambiguous`)

A payment reaches `AMBIGUOUS` when a PSP call gets no response at all
(not a decline — a timeout/network failure) and a same-provider retry
also gets no response — see
[`../../business-domain/payment-lifecycle.md`](../../business-domain/payment-lifecycle.md)'s
note on `AMBIGUOUS`. An automated sweep tries to resolve one first by
asking the PSP directly what happened; these endpoints cover listing,
triggering that sweep on demand, and the manual escape hatch for
whatever it doesn't resolve within its own retry budget.

- **Roles**: `ADMIN`, `OPERATOR`

### `GET /admin/payments/ambiguous`

List `AMBIGUOUS` payments across every merchant. Optional
`?olderThanMinutes=` — omit (or `0`) to list every currently
`AMBIGUOUS` payment regardless of age.

**Shape**: `{ paymentId, merchantId, amount, currency, pspProvider?, failureReason, createdAt, ageMinutes, ambiguousAutoRetryCount }`

### `POST /admin/payments/ambiguous/run-auto-resolution`

Triggers the automated PSP-query resolution sweep on demand — the same
logic the periodic background job runs, without waiting for its
schedule. For each eligible `AMBIGUOUS` payment (still `AMBIGUOUS`,
under the auto-retry attempt cap, old enough that the PSP has plausibly
had time to recover from whatever caused the original timeout), asks
the PSP what actually happened via a read-only lookup keyed by
idempotency key — not a resubmitted charge; this system never keeps the
card reference past the original request, so there's nothing to
resubmit with even if it wanted to. `SUCCEEDED` books the same ledger
entries a webhook confirmation would; `FAILED` records that no charge
occurred; if the PSP still has no record either, the attempt count
increments and it's left for the next sweep (or escalated to a human
via the stale alert below, once the attempt cap is reached).

**Response `200`**: `{ succeeded: number, failed: number, stillUnknown: number, skipped: number }`

### `POST /admin/payments/:id/resolve-ambiguous`

Records what actually happened at the PSP — the manual path, for
whatever the automated sweep above hasn't resolved (or when an operator
needs to close one out immediately rather than wait for the sweep).
`SUCCEEDED` books the same ledger entries a webhook confirmation would
(fee/reserve/split resolution, a real ledger outbox entry) — this is
recording a real charge as collected, beyond just flipping a status flag.
`FAILED` records that no charge occurred; nothing is booked.

**Body**: `{ outcome: 'SUCCEEDED'|'FAILED', pspTransactionId?: string, reason: string }`
— `pspTransactionId` is required when `outcome` is `SUCCEEDED` (an
ambiguous outcome never received one automatically; that's what made
it ambiguous). `reason` is always required — this is a manual override
of financial state, so it always needs a stated justification.

**Response `200`**: the payment detail shape (same as `GET /payments/:id`),
plus a permanent audit trail for this action: `ambiguousResolvedBy`
(the resolving ADMIN/OPERATOR's `merchantId`), `ambiguousResolvedReason`
(the `reason` supplied), `ambiguousResolvedAt`. These three fields stay
unset for a payment the automated sweep resolved — the audit trail only
ever records an actual human decision.

- **Errors**: `404` payment not found; `409` payment is not currently
  `AMBIGUOUS`; `422` `outcome: 'SUCCEEDED'` without `pspTransactionId`,
  or `reason` missing/empty.

---

## Health (`/health`) — unversioned, no `/api` prefix

Kubernetes probe contract — fixed paths owned by infrastructure,
separate from this API's versioned surface.

- **Public**, no auth.

| Endpoint | Purpose |
|---|---|
| `GET /health` | Readiness: DB ping + heap/RSS thresholds. `503` if any indicator is down. |
| `GET /health/live` | Liveness: just confirms the process is running. Always `200` if reachable at all. |
| `GET /health/ready` | Readiness: DB ping only (narrower than `/health`). |

## Metrics (`/metrics`) — unversioned, no `/api` prefix

Prometheus scrape endpoint (`text/plain; version=0.0.4`).

- **Public**, no auth (matches the Prometheus scrape convention — access
  control belongs at the network layer for a metrics endpoint).

| Metric | Labels | Meaning |
|---|---|---|
| `omniswitch_psp_circuit_breaker_state` | `provider` | 0=CLOSED, 1=HALF_OPEN, 2=OPEN |
| `omniswitch_psp_success_rate_percent` | `provider` | Rolling 15-minute window |
| `omniswitch_psp_avg_latency_ms` | `provider` | |
| `omniswitch_ledger_outbox_pending_total` | — | Events awaiting relay |
| `omniswitch_ledger_outbox_failed_total` | — | Dead-lettered events |
| `omniswitch_payments_total` | `status`, `provider` | Payment volume — pull-computed from the `payments` table at scrape time, rather than an in-process counter (see [`system-design.md`](../system-design.md#5-cross-cutting-infrastructure-concerns) for why that distinction matters across replicas) |

Plus default Node.js/process metrics from `prom-client`'s
`collectDefaultMetrics()` (heap, event loop lag, GC, CPU).
