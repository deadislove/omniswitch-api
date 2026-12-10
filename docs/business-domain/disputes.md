# Dispute Resolution

This describes what a `Dispute` is, how it's created and resolved, and
the policy that decides whether this platform contests one automatically.
Written for someone who needs to reason about dispute behavior without
reading the service code line by line — see
[`payment-lifecycle.md`](./payment-lifecycle.md#dispute-accounting) for
the ledger/accounting mechanics (what booking happens when a dispute is
lost) and
[`future-directions.md`](./future-directions.md#dispute-resolution-workflow)
for what's still genuinely missing.

## Why this is a separate domain object rather than a payment status

A chargeback reported by a PSP could, in principle, just flip a payment's
status to `DISPUTED` and stop there. That loses real information a
dispute actually carries: its own lifecycle (has evidence been
submitted? is the PSP still reviewing it? did the merchant win or lose?),
a response deadline that's meaningfully different from anything a
`Payment` tracks, and — once it resolves — a specific economic
consequence (money clawed back, or not) distinct from a merchant-initiated
refund. `Dispute` exists so an operator has something to look at and act
on that isn't just "this payment's status changed."

## States

```
NEEDS_RESPONSE ──────► UNDER_REVIEW ──────► WON
       │                    │          │
       │                    │          └───► LOST
       │                    │
       │                    └───► PRE_ARBITRATION ──ACCEPT──► LOST
       │                               (ADYEN only)   │
       │                                              └─DECLINE─► ARBITRATION ──► WON / LOST
       │
       └───────────────────────────────────► WON / LOST
              (resolved directly — withdrawn, or the
               response window lapsed with nothing submitted)
```

- **`NEEDS_RESPONSE`**: the starting state, set the moment a PSP reports a
  new dispute. `respondBy` defaults to 7 days out — a documented default,
  since neither PSP's webhook actually supplies a real deadline.
- **`UNDER_REVIEW`**: evidence has been submitted — either an operator's
  own submission via `POST /admin/disputes/:id/evidence`/
  `:id/structured-evidence`, or an automatic one the auto-decision policy
  already sent (see below). The decision now belongs to the PSP/card
  network — this platform doesn't have a further say *unless* the issuer
  declines the defense and the dispute is ADYEN-routed (see below).
- **`PRE_ARBITRATION`** / **`ARBITRATION`** — **ADYEN-routed disputes
  only.** Confirmed against each PSP's official API docs rather than assumed:
  Stripe's Dispute object `status` enum
  (`warning_needs_response`/`warning_under_review`/`warning_closed`/
  `needs_response`/`under_review`/`appeal_needs_response`/
  `appeal_under_review`/`won`/`lost`/`prevented`) has no equivalent
  stage at all — a Stripe-routed dispute can never reach either state,
  enforced in `Dispute.openPreArbitration()` by checking `pspProvider`
  directly, rather than left as a documentation-only expectation. Adyen's
  Dispute Management API does expose this as a real, actionable stage:
  the issuer declining the defense opens `PRE_ARBITRATION`
  (`PREARBITRATION_OPEN`), and this platform (or an operator, or Adyen on
  this platform's behalf when it isn't eligible to decide directly) must
  accept (→ `LOST`, immediately) or decline (→ `ARBITRATION`, escalating
  to the scheme for a binding ruling that later arrives as a normal
  `WON`/`LOST` resolution webhook). See "Pre-arbitration" below for the
  auto-decision policy.
- **`WON`** / **`LOST`**: terminal, reached only by the PSP/card network's
  own decision arriving via webhook — never something this platform or a
  merchant decides directly. Reachable straight from `NEEDS_RESPONSE`
  too: a dispute can resolve without the merchant ever formally
  submitting evidence (withdrawn, or the response window simply lapsed).

## The auto-decision policy

Every new dispute gets classified once, at creation, into `ACCEPT`,
`CONTEST`, or `MANUAL_REVIEW` — so routine disputes don't all sit at
`NEEDS_RESPONSE` waiting on an operator to make an obvious call by hand.

**Amount is checked first, against a threshold that now depends on the
charging merchant's own risk tier.** Base threshold is illustrative
default $15 (`DISPUTE_AUTO_ACCEPT_THRESHOLD_MAJOR_UNITS`); below it, the
recommendation is `ACCEPT` regardless of reason — an economically cheap
dispute usually isn't worth contesting no matter why it was filed, the
same call a human operator would make first. `DisputeService.recordDispute()`
now re-evaluates the merchant's current tier (via `RiskTieringService.
evaluateMerchant()`, computed live rather than read from a persisted
value — see
[`risk-and-fraud.md`](./risk-and-fraud.md)) right before applying this
threshold:

| Merchant risk tier | Effective threshold | Why |
|---|---|---|
| `LOW` | base × 0.5 (`DISPUTE_LOW_RISK_THRESHOLD_MULTIPLIER`) | Fewer disputes auto-accepted outright — worth contesting more aggressively for a merchant with a strong track record. |
| `MEDIUM` / no evaluable tier | base, unchanged | Same behavior as before this existed. |
| `HIGH` | base × 2 (`DISPUTE_HIGH_RISK_THRESHOLD_MULTIPLIER`) | More small disputes auto-accepted outright — not spending contest effort on a merchant already flagged higher-risk. |

A merchant under a manual `reserve-policy` override
(`riskTierAutoManaged = false`) has no evaluable tier for this purpose
either — `RiskTieringService.evaluateMerchant()` returns no tier for a
manually-overridden merchant (same invariant that keeps the nightly sweep
from touching one), so the dispute policy falls back to the base
threshold, same as an unclassified merchant. See
[`future-directions.md`](./future-directions.md#dispute-resolution-workflow)
for the real break-even calculation
[`../technical/tests/threshold-calibration.md`](../technical/tests/threshold-calibration.md)
ran against synthetic data to check the base default against.

**Reason code decides the rest — and a `LOW`-tier merchant gets one more
contestable reason than everyone else:**

| Reason code | Auto-decision | Why |
|---|---|---|
| `product_not_received` | `CONTEST` (templated) | Shipment/delivery records are the kind of evidence a template can point at generically. |
| `duplicate` | `CONTEST` (templated) | "These are two distinct transactions" is checkable from records alone. |
| `subscription_canceled` | `CONTEST` (templated) for `LOW`-tier merchants; `MANUAL_REVIEW` otherwise | Needs the actual cancellation-policy/timestamp comparison — templatable in principle, but only extended to merchants with a strong-enough track record to trust the template's default framing. |
| `fraudulent` | `MANUAL_REVIEW`, at every tier | Deliberately **never** auto-contested regardless of risk tier — a card-not-present fraud claim needs real evidence (AVS/CVV match, 3DS proof, account history) and often turns on liability-shift rules a generic template can't speak to. This is an evidentiary limitation rather than a risk-tier judgment call, so tier never changes it. |
| anything unrecognized | `MANUAL_REVIEW` | Default when this platform hasn't classified a reason code. |

`CONTEST` is the one recommendation that actually *acts*: it immediately
calls the PSP with the templated evidence string, moving the dispute
straight to `UNDER_REVIEW` before an operator ever sees it —
representment happens automatically — more than just a recommendation
logged for later. `ACCEPT`/`MANUAL_REVIEW` are advisory only; this platform has no
PSP "accept/close" action to call, so `ACCEPT` just tells an operator not
to bother. Every dispute — regardless of which way the auto-decision
went — also carries `evidenceGuidance`, reason-code-specific guidance on
what evidence would actually be needed to win, so an operator overriding
a `MANUAL_REVIEW` recommendation isn't starting from nothing. The
`GET /admin/disputes` response also carries `merchantRiskTierAtDecision`
— an audit-only snapshot of what tier was actually in effect at the
moment this decision was made, rather than a live join, so a later tier change
never rewrites the historical record of what this dispute's decision was
actually based on.

**Deliberately simple, illustrative thresholds — not calibrated against
real chargeback win-rate data.** The merchant's own dispute history now
*does* feed in, via risk tier (a change from before) — the card network
involved and jurisdiction-specific evidence requirements still don't,
which remain out of scope for this platform's dispute policy today.

## Representment

`POST /admin/disputes/:id/evidence` (ADMIN/OPERATOR) calls the PSP and
only moves the dispute to `UNDER_REVIEW` if the PSP actually accepts the
submission — a failed PSP call leaves the dispute at `NEEDS_RESPONSE`
rather than silently marking it as responded-to. A dispute the auto-decision policy
already moved to `UNDER_REVIEW` (a `CONTEST` case) correctly rejects a
second, human submission with `409` — the same one-shot constraint a
human's own submission has against itself.

## Structured evidence (Compelling Evidence 3.0-shaped)

`POST /admin/disputes/:id/structured-evidence` is an alternative to
`:id/evidence` for the single highest-value, most automatable evidence
category this platform can assemble: Visa's Compelling Evidence 3.0
(CE3.0) rule for card-not-present fraud disputes, answerable entirely
from this platform's own transaction history rather than needing
anything new from the merchant.

Eligibility (`evaluateCompellingEvidence3Eligibility()` in
`dispute-evidence.ts` — numbers cross-checked against multiple
payment-industry chargeback-management sources, consistent across
sources, but not Visa's own Core Rules text directly, which isn't
freely public):

- At least 2 prior transactions from the same cardholder, none of them
  themselves disputed/charged back/refunded for fraud.
- Those prior transactions fall 120–365 days before the disputed one.
- At least 2 data points match between the prior and disputed
  transactions, and at least one of those matches must be an
  account/device-level identifier (`ACCOUNT_ID`/`DEVICE_FINGERPRINT`) —
  order-level-only coincidences (a shared IP or shipping address alone)
  don't qualify. `DEVICE_FINGERPRINT` reuses the `deviceFingerprintId`
  this platform's fraud-signal-scoring work already captures per charge
  (see [`risk-and-fraud.md`](./risk-and-fraud.md#per-charge-fraud-signal-scoring-velocitydevice-consistency-signal))
  — the same history that flags a device as high-velocity-suspicious
  can also prove it's the *same, familiar* device across a cardholder's
  legitimate repeat purchases.

For a Stripe-routed dispute, this platform doesn't re-derive eligibility
at all: Stripe's own `enhanced_eligibility_types` field (captured on
`charge.dispute.created` into `Dispute.enhancedEligibilityTypes`) already
says whether a given dispute qualifies for `visa_compelling_evidence_3` —
there's no reason to recompute something Stripe already told this
platform. The eligibility function above is for the Adyen path (no
equivalent field) and as a sanity check on manually-assembled evidence
regardless of PSP — submitting evidence that doesn't actually meet the
criteria just wastes the one representment attempt a dispute gets.

## Pre-arbitration (ADYEN only)

When Adyen's issuer declines the defense submitted at the representment
step, `PREARBITRATION_OPEN` moves the dispute to `PRE_ARBITRATION` — see
"States" above for why this path is structurally unreachable for a
Stripe-routed dispute. `WebhookProcessingService` reacts to this the same
way it reacts to a new dispute being created: compute a recommendation,
act on it immediately if confident, otherwise leave it for an operator.

`decidePreArbitrationAction()` in `dispute-policy.ts` reasons over a
normalized reason category (`FRAUD`/`AUTHORIZATION`/`PROCESSING_ERROR`/
`CONSUMER_DISPUTE`/`UNKNOWN`) rather than either PSP's raw reason string
directly — necessary because Stripe's `reason` field is Stripe's *own*
normalized taxonomy (confirmed against Stripe's official docs:
`fraudulent`/`duplicate`/`product_not_received`/etc. — the exact same
values `AUTO_CONTESTABLE_REASONS` above already keys off), while Adyen's
`chargebackReasonCode` exposes the **raw network code** (e.g. Visa's
`10.4`) — two genuinely different abstraction levels rather than two dialects
of the same thing. `categorizeDisputeReason(pspProvider, reason)` maps
either shape onto the same four-way category.

| Below the auto-accept threshold | Category | Decision | Why |
|---|---|---|---|
| Yes | any | `ACCEPT` | Same economic reasoning as the base auto-decision policy — not worth an arbitration filing fee either. |
| No | `FRAUD` | `MANUAL_REVIEW` | **Never** auto-declines (escalates) a fraud claim — the issuer already rejected the first defense to reach pre-arbitration at all, and a fraud claim rarely gets stronger on a second look. Committing to an arbitration fee needs a human's judgment here rather than a template. |
| No | `PROCESSING_ERROR` / `CONSUMER_DISPUTE` | `DECLINE` (escalate) | The same categories the base representment policy already treats as template-winnable — worth the filing fee to push to a binding ruling. |
| No | `AUTHORIZATION` / `UNKNOWN` | `MANUAL_REVIEW` | No strong enough signal either way. |

`ACCEPT` resolves the dispute to `LOST` immediately (Adyen: "results in
loss") — no further cost, same as conceding at the base policy stage.
`DECLINE` calls `PSPAdapterPort.respondToPreArbitration()` and moves the
dispute to `ARBITRATION`, which later resolves to `WON`/`LOST` via the
normal resolution webhook once the scheme rules (`SECOND_CHARGEBACK`
→ `LOST`, `CHARGEBACK_REVERSED` → `WON`) — `POST /admin/disputes/:id/pre-arbitration`
(ADMIN/OPERATOR) is the same decision, manually, for the `MANUAL_REVIEW`
cases this auto-policy declines to touch.

## Resolution

Arrives via a second webhook — a PSP/card-network decision, never
something this platform or the merchant decides directly.

- **`WON`**: the payment returns to whichever status it was in *before*
  the dispute (`SUCCEEDED`, or `PARTIALLY_REFUNDED` if a refund predated
  the dispute) — never unconditionally reset to `SUCCEEDED`, which would
  silently erase an earlier refund.
- **`LOST`**: the payment moves to `REFUNDED` and the *remaining*
  refundable balance at dispute-creation time is clawed back — not
  necessarily the full original charge amount, if a refund already
  happened before the dispute started. See
  [`payment-lifecycle.md`](./payment-lifecycle.md#dispute-accounting) for
  the ledger mechanics this reuses (a lost dispute books like a refund,
  because economically it is one — just not merchant-initiated).

Both `dispute.created` and `dispute.resolved` are structured events, and
`DisputeNotificationListener` (an `@OnEvent` subscriber) now actually
delivers them to the merchant — the first real subscriber either event
ever had. Delivery channel is per-merchant
(`MerchantEntity.disputeNotificationChannel`, defaulting to `WEBHOOK` —
the only channel that needs no merchant-side setup beyond a URL) via
`DisputeNotificationDispatcherService`, one of three adapters:

- **`WEBHOOK`** (default) — POSTs to `disputeNotificationTarget`, signed
  with the merchant's own `hmacSecretCiphertext` (the same key that
  signs their *inbound* requests via `HmacSignatureGuard`) so they can
  verify it genuinely came from this platform without a second
  credential — `X-OmniSwitch-Signature`, same HMAC scheme
  `StripeWebhookGuard` verifies incoming PSP webhooks with, just
  outbound.
- **`SLACK`** — POSTs Slack's own `{text}` shape straight to a Slack
  Incoming Webhook URL; no separate credential needed, since the URL's
  secrecy already is the access control.
- **`EMAIL`** — genuinely needs a real transactional-email provider
  integration (unlike webhook/Slack, a plain HTTP POST isn't itself a
  working email mechanism) — `EMAIL_PROVIDER_URL` points at one, mocked
  by `scripts/mock-psp/server.js`'s `/v1/email/send` in dev/test.

A merchant with no `disputeNotificationTarget` configured (every
merchant created before this existed) is skipped silently instead of
sent to an empty destination — see
`PATCH /admin/merchants/:id/dispute-notification-channel` to configure
one. A delivery failure is logged, never allowed to break dispute
processing itself.

The actual HTTP-POST/HMAC-signing mechanics behind all three adapters
live in shared code
(`src/shared/utils/notification-delivery.util.ts`)
rather than copy-pasted per event family — `SubscriptionNotificationListener`
(see [`subscriptions.md`](./subscriptions.md)) reuses the exact same
delivery functions for `subscription.past_due`/`subscription.canceled`,
via its own independent `subscriptionNotificationChannel`/
`subscriptionNotificationTarget` fields.

## Agent/dispute attribution (Phase 1)

Every `Dispute` now snapshots `delegationId`/`initiatedBy` from the
underlying `Payment` at `DisputeService.recordDispute()` time — read via
`PaymentRepositoryPort.findByIdOnMaster()`, bypassing the ambient
replica-routed connection, since a dispute can (in tests, and in
principle in production) arrive moments after the very charge that
created the payment record, which can lose the race against the
replica's ~1s streaming lag. `initiatedBy` is `'human'` for the vast
majority of charges and `'agent'` only for one made through a
`Delegation` (see [`future-directions.md`](./future-directions.md#agentic-payments));
`delegationId` is `null` whenever `initiatedBy` is `'human'`. Both are
exposed on `GET /admin/disputes`/`GET /admin/disputes/:id`.

**Data capture only.** This doesn't decide who's liable when an
agent-initiated charge is disputed — the platform, the merchant, or
whoever operates the agent — that's a genuinely unresolved industry
question. It makes "was this an agent-initiated charge" an actually
queryable fact instead of invisible, which is what any real
liability-attribution policy would need as a starting point.

## Not modeled

Partial-amount disputes — a dispute is always assumed to cover the full
charged amount. Real-world chargebacks usually are, but not always.
