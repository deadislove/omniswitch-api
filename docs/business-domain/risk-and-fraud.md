# Risk & Fraud Signals

This describes the six independent signals this platform tracks —
reserve-driving risk tiering (a chargeback-history signal),
chargeback-monitoring-program observation (a network-compliance
signal — see below for how this differs from risk tiering despite
both reading dispute history), ambiguous-payment risk monitoring (a
PSP-reliability signal), AML review observation (a HIGH-industry
hard-decline signal), sanctions/watchlist screening (a
legal-obligation signal), and per-charge fraud-signal scoring
(a velocity/device-consistency signal, the one signal below that's
evaluated per-*transaction* rather than per-*merchant*) — and why
they're kept as separate mechanisms rather than merged into one "risk
score." The next section makes that argument for the original two;
chargeback monitoring, AML review, sanctions screening, and per-charge
fraud-signal scoring each answer a further, differently-shaped question
still, covered in their own sections below. See
[`ledger-and-settlement.md`](./ledger-and-settlement.md#merchant-risk-tiering--reserves)
for the ledger/reserve mechanics and
[`future-directions.md`](./future-directions.md#merchant-risk-tiering--reserves)
for what's still genuinely missing from the tiering model.

## Why two separate signals instead of one risk score

It's tempting to fold every "something's off with this merchant" signal
into a single number. This platform deliberately doesn't:

- **Risk tiering** answers "is this merchant's chargeback history bad
  enough that we should hold back more of their money, for longer?" — a
  *financial* question, driving a *financial* consequence (`reserveBps`/
  `reserveHoldDays`).
- **Ambiguous-risk monitoring** answers "have PSP calls for this
  merchant been failing to return a clear answer often enough to worry
  about?" — an *operational reliability* question about this platform's
  own integration health — not necessarily anything the merchant did
  wrong. A merchant with a run of `AMBIGUOUS` payments might just be the
  victim of a flaky PSP connection rather than a real fraud risk.

Conflating these would mean a PSP having a bad day could look
indistinguishable from a merchant actually bleeding chargebacks — two
situations that call for completely different responses (investigate the
PSP integration vs. hold back more money). Keeping them separate means
each can be reasoned about, and acted on, independently.

## Risk tiering (chargeback-driven reserves)

`RiskTieringService` recomputes each auto-managed merchant's trailing
90-day **lost-dispute rate** — `LOST` disputes divided by settled charges
in that window — and maps it to one of three tiers, each with its own
reserve policy:

| Tier | Trigger (lost-dispute rate) | Reserve | Hold period |
|---|---|---|---|
| `LOW` | ≤0.5% | 0 bps | 0 days |
| `MEDIUM` | >0.5% | 500 bps (5%) | 30 days |
| `HIGH` | >1% | 1500 bps (15%) | 90 days |

Both thresholds are env-configurable
(`RISK_TIER_HIGH_THRESHOLD`/`RISK_TIER_MEDIUM_THRESHOLD`) — see
[`future-directions.md`](./future-directions.md#merchant-risk-tiering--reserves)
for the real precision/recall numbers a calibration exercise measured
against a synthetic population, and why the fixed thresholds above are
still what ships.

**Sample-size gated.** Below 10 settled charges in the trailing window, a
merchant's rate is statistical noise (one dispute out of three charges is
a meaningless "33%") — evaluation is skipped entirely and the existing
reserve policy is left untouched rather than reacting to too small a
sample.

**The lost-dispute-rate base signal moves in both directions.** Every
sweep recomputes from the current 90-day window from scratch — a
merchant whose chargeback rate climbs gets escalated; one that cleans up
its history tapers back down on its own, on the next tick. The MCC/
account-age/KYC modifiers layered on top (below) are different:
escalation-only, one step at a time, never lowering what the base signal
alone would say.

**A manual override always wins.** An operator's own
`PATCH /admin/merchants/:id/reserve-policy` call sets a merchant's
reserve directly *and* flips `riskTierAutoManaged` to `false` — the next
sweep leaves that merchant alone until an operator explicitly
re-enables automation via `PATCH /admin/merchants/:id/risk-tier-auto`. A
hand-tuned reserve is never silently overwritten by the sweep. This isn't
just a sweep-scheduling detail — `RiskTieringService.evaluateMerchant()`
itself (the single-merchant entry point, beyond just the sweep's batch
query) refuses to evaluate a `riskTierAutoManaged = false` merchant at
all, returning no tier. Every caller of `evaluateMerchant()` inherits
this, including `DisputeService`'s dispute-policy tier lookup (see
[`disputes.md`](./disputes.md#the-auto-decision-policy)) — a manually
overridden merchant falls back to the base dispute threshold/reason set,
the same as an unclassified one, rather than the system's own recomputed
tier silently influencing a decision the operator has already overridden. A manual
*escalation* through this endpoint also tops up already-`HELD` reserves
to the new rate, the same way the automated sweep's own escalation does
(see "Escalation now reaches back to already-booked reserves" below) —
an operator's own judgment that risk has increased is, if anything, a
more deliberate signal than an automated one, and there's no reason it
should only reach *future* charges. `MerchantService.updateReservePolicy()`
emits `merchant.reserve_policy.escalated` (only when the new rate is
higher than the previous one) and `ReservePolicyEscalationListener` (in
`PaymentModule`, which `MerchantModule` can't call directly — see that
listener's own docblock for why this crosses module boundaries via an
event, the same seam dispute/subscription notifications already use)
reacts to it.

**On demand or scheduled.** The sweep runs daily
(`EVERY_DAY_AT_2AM`), or immediately via `POST /admin/risk-tiering/run`
— the same dual on-demand-plus-scheduled shape
`ReconciliationService`/`ReserveService` use elsewhere in this codebase.

**MCC code, account age, and KYC status now escalate the tier
(Phase 1)** — each one step up, never down, and only ever on top of
whatever the lost-dispute-rate base signal already computed:
- A `HIGH`-classified MCC (`PATCH .../mcc-code`, looked up via
  `src/modules/merchant/mcc-risk-lookup.ts`'s real, public MCC risk
  table) escalates one tier.
- An account younger than `RISK_TIER_NEW_MERCHANT_AGE_DAYS` (default 30)
  escalates one tier — no track record yet isn't "safe," the
  lost-dispute-rate signal just hasn't caught up.
- An unverified `kycStatus` forces `HIGH` outright, but only for
  `CONNECTED` merchants — `kycStatus` stays `NOT_STARTED` forever for a
  `PLATFORM` merchant by design (see `MerchantEntity`'s own docblock), so
  this check is skipped entirely for those.

**Dispute reason code now feeds the base signal too (Phase 1).** The
lost-dispute-rate calculation itself weights each `LOST` dispute by
reason (`src/modules/payment/domain/services/dispute-risk-weight.ts`)
instead of counting every one identically: `fraudulent` at full weight,
`product_not_received`/`subscription_canceled` at half,
`duplicate` at a quarter — the same reason-code vocabulary
`dispute-policy.ts`'s auto-contest table already uses. An unlisted
reason code defaults to full weight — the conservative choice, since
treating an unrecognized reason as low-risk by default could silently
under-count real risk as new reason codes appear at the PSP level
before this table is updated to know about them. Two merchants with
the same raw *count* of `LOST` disputes can land in different tiers
depending on why those disputes were lost.

**Escalation now reaches back to already-booked reserves (Phase 1) —
both when the sweep escalates and when an operator manually escalates
via `PATCH .../reserve-policy`.** Whenever a merchant's effective tier
*escalates* (never on de-escalation, whether that escalation came from
the sweep's own computation or a manual PATCH — see "A manual override
always wins" above for the manual path's event-based wiring),
`ReserveService.topUpHeldReservesForMerchant()` tops up every
still-`HELD` reserve for that merchant to the new rate — a real risk
event shouldn't leave an older, already-in-flight charge under-reserved
just because it was booked before the escalation. A hold already
`RELEASED` by the time the escalation happens is untouched (its funds
already left the reserve account), and a later de-escalation never
reverses a top-up that already happened. See
[`future-directions.md`](./future-directions.md#merchant-risk-tiering--reserves)
for the fuller list, including the real (synthetic-data) calibration
exercise this platform has actually run against these thresholds.

## Chargeback-monitoring-program observation (network-compliance signal)

Real card networks run mandatory merchant monitoring programs — Visa's
Dispute Monitoring Program (VDMP) and Mastercard's Excessive Chargeback
Program (ECP) — that flag a merchant whose dispute-to-settled-charge
ratio crosses a published threshold. An acquirer is contractually
obligated to track this and respond; a merchant that stays flagged long
enough risks escalating fines and eventually forced termination from
the network (see
[`merchants.md#account-termination-for-cause-and-the-match-report`](./merchants.md#account-termination-for-cause-and-the-match-report)
for what that termination actually looks like in this system).
`ChargebackMonitoringService` models the flagging mechanism.

**Why this is a separate service from risk tiering, despite both
reading dispute history**: the two answer genuinely different
questions, with genuinely different inputs.

| | Risk tiering | Chargeback monitoring |
|---|---|---|
| Question | Should this merchant's reserve rate change? | Is this merchant at risk of a network compliance penalty? |
| Numerator | `LOST` disputes only — a dispute this platform actually lost money on | Every dispute received, regardless of outcome — a network penalizes the chargeback landing at all, before anyone knows who wins it |
| Window | 90 days | 30 days, closer to a network's own monthly assessment cadence |
| Consequence | Adjusts `reserveBps`/`reserveHoldDays` | Flags `chargebackMonitoringTier` and notifies; never touches the reserve |

A merchant could plausibly sit in `RiskTieringService`'s `LOW` tier
(few disputes actually lost) while still tripping chargeback
monitoring (many disputes received, win or lose) — that gap is the
whole reason this needed its own service rather than a second
threshold bolted onto `RiskTieringService`.

**Tiers**: `NONE` → `MONITORING` (>0.65% dispute rate) →
`EXCESSIVE` (>1.8% dispute rate), evaluated over a trailing 30-day
window of settled charges, gated at a minimum of 10 settled charges in
that window so a tiny sample doesn't produce a meaningless percentage.
Both thresholds are illustrative — round numbers in the real
neighborhood of Visa VDMP's published tiers, left uncalibrated against
this project's own synthetic data — and
env-configurable (`CHARGEBACK_MONITORING_THRESHOLD`/
`CHARGEBACK_EXCESSIVE_THRESHOLD`) per deployment.

**Notifies on tier *change* in either direction** — unlike AML review
observation below (notifies once on first trip, silent on every
subsequent incident while already flagged), an operator watching for a
network compliance fine cares about escalation, but also wants to know
the moment a merchant works its way back out of the program. Same
per-merchant channel configuration shape as every other signal here
(`PATCH /admin/merchants/:id/chargeback-monitoring-notification-channel`).

**Same manual-override posture as risk tiering and the other
auto-managed signals**: `PATCH /admin/merchants/:id/chargeback-monitoring`
sets the tier by hand (reason required, audited) and disables
`chargebackMonitoringAutoManaged`, until
`PATCH /admin/merchants/:id/chargeback-monitoring-auto` re-enables it.
Daily sweep (`EVERY_DAY_AT_3AM`, a different slot from risk tiering's
2AM so neither sweep's batched reads land in the same minute) — no
on-demand run endpoint, since a dispute-rate history doesn't "age out"
the way an ambiguous-outcome incident does, so there's nothing a
run-now call would resolve faster than the next scheduled tick.

## Ambiguous-risk monitoring (PSP-reliability signal)

A payment lands in `AMBIGUOUS` status when a PSP call gets no definitive
response at all — see
[`payment-lifecycle.md`](./payment-lifecycle.md) for what causes that and
how individual `AMBIGUOUS` payments get resolved.
`AmbiguousRiskMonitoringService` watches for a *pattern* of these across
a merchant, independent of what eventually happens to any single one.

**Two independent triggers**, evaluated right after each payment
transitions to `AMBIGUOUS`:

1. **Volume**: more than a configurable threshold
   (`AMBIGUOUS_RISK_DAILY_THRESHOLD`, default 100) of ambiguous incidents
   in a rolling 24-hour window.
2. **Streak**: the merchant's last N payments
   (`AMBIGUOUS_RISK_CONSECUTIVE_THRESHOLD`, default 5) were *all*
   ambiguous — a stronger, more specific signal than raw volume: a
   high-volume merchant could rack up several incidents during a PSP's
   bad stretch without every single charge being affected, but an
   unbroken streak is harder to explain away that way.

**Purely observational.** Tripping either trigger sets
`MerchantEntity.ambiguousRiskFlagged` — visible to an operator via
`GET /admin/merchants` — but changes nothing about how that merchant's
charges are actually processed. No throttling, no forced review, no
different routing. Whether to add an active-enforcement layer on top is a
deliberately separate, not-yet-made decision — flagging and *acting* on a
flag are kept apart so the signal can be observed and trusted before
anything automated reacts to it.

**Auto-clears itself.** A flag isn't permanent: if no new incident
happens for a configurable window (`AMBIGUOUS_RISK_AUTO_CLEAR_DAYS`,
default 60 days), a daily sweep clears it automatically — checked via the
same dual on-demand (`POST /admin/merchants/ambiguous-risk/run-auto-clear`)
plus scheduled shape risk tiering uses. Same manual-override posture as
risk tiering, too: `PATCH /admin/merchants/:id/ambiguous-risk` sets the
flag by hand and disables automation for that merchant, until
`PATCH /admin/merchants/:id/ambiguous-risk-auto` re-enables it.

## AML review observation (HIGH-industry hard-decline signal)

Every industry classification carries some potential money-laundering
exposure, but a `HIGH`-`industryRiskCategory` merchant (gambling, dating/
escort services, telemarketing, cryptocurrency — see
`mcc-risk-lookup.ts`) racking up hard-declines (stolen/lost/fraudulent-
card-class outcomes, beyond just any decline — see
`decline-code-classifier.ts`) in a short window is exactly the kind of
cross-referenceable signal that's too hard to fully automate a judgment
from, but easy to surface for a human reviewer. `AmlReviewMonitoringService`
implements that: a warning flag rather than an automated block — the actual
judgment of whether a given HIGH-industry merchant poses real AML risk
still requires a human to look, the same posture every other MCC-risk
decision in this codebase already takes: manual onboarding review, never
a programmatic accept/reject.

**Evaluated inline**, right after a charge is marked `FAILED` — same
"evaluate synchronously on the triggering event, no separate detection
sweep" shape ambiguous-risk monitoring uses. Because a subscription's
recurring charge goes through the exact same `PaymentCheckoutSaga` a
one-off charge does, a subscription's hard-declines are covered by this
same single integration point — no separate wiring for recurring vs.
one-off charges.

**Trigger**: `AML_REVIEW_HARD_DECLINE_THRESHOLD` (default 5) hard-decline
events within a trailing `AML_REVIEW_WINDOW_DAYS` window (default 30),
for a `HIGH`-industry merchant only — a `LOW`/`MEDIUM`/`UNKNOWN`-industry
merchant's hard-decline is treated as ordinary card-testing/fraud noise
rather than an AML-adjacent signal.

**Purely observational, same as ambiguous-risk monitoring** — sets
`MerchantEntity.amlReviewFlagged`, visible via `GET /admin/merchants`,
but does not throttle, block, or re-route that merchant's charges.
Same manual-override posture too: `PATCH /admin/merchants/:id/aml-review`
sets the flag by hand (reason required, audited) and disables
`amlReviewAutoManaged` until `PATCH /admin/merchants/:id/aml-review-auto`
re-enables it. Unlike ambiguous-risk monitoring, there is **no auto-clear
sweep** — a HIGH-industry merchant's hard-decline history doesn't "age
out" the way a PSP-reliability incident does; the flag stays live until a
human actually clears it.

**Fires a real notification.** Unlike ambiguous-risk monitoring
(deliberately silent), a HIGH-industry merchant crossing this threshold
is compliance-relevant enough to page someone in real time —
`PATCH /admin/merchants/:id/aml-review-notification-channel` configures
EMAIL/Slack/webhook delivery per merchant, reusing the same
`postJsonNotification`/HMAC-signing mechanism dispute and subscription
notifications already use. Sent once per trip, never re-sent on every
subsequent hard-decline while already flagged.

**Scoped deliberately narrow.** This only cross-references decline
behavior against a merchant's already-known industry classification —
it does not attempt to calibrate a numeric threshold the way risk
tiering's reserve tiers do (see `docs/technical/tests/threshold-
calibration.md` for why an MCC risk table is a categorical judgment
rather than a statistical one), and it does not introduce a second industry-risk
taxonomy alongside `industryRiskCategory`.

## Sanctions/watchlist screening (onboarding + periodic re-screening)

The three signals above all answer some form of "is this merchant's
*behavior* risky." Sanctions screening answers a different kind of
question entirely: "is this merchant, by legal identity, someone this
platform is required to refuse to do business with at all" — see
[`compliance-and-security.md#sanctionswatchlist-screening-who-this-platform-is-legally-required-to-refuse`](./compliance-and-security.md#sanctionswatchlist-screening-who-this-platform-is-legally-required-to-refuse)
for why that's a legal question rather than a risk-appetite one, and why it
therefore can't be treated the way the other three signals are.

**`SanctionsScreeningPort`** takes a name (plus optional tax ID/country)
and returns one of three outcomes:

- **`CLEAR`** — no meaningful match against the configured list.
- **`POTENTIAL_MATCH`** — a fuzzy match below the confidence threshold
  configured as "certain" (`SANCTIONS_MATCH_THRESHOLD`). Common names
  produce these routinely; treating every one as a confirmed hit would
  refuse real merchants over coincidence, so this is a visibility flag
  rather than a block — `MerchantEntity.sanctionsScreeningStatus` is set, a
  real-time notification fires (same channel-configuration shape as
  AML review, below), and `PATCH /admin/merchants/:id/sanctions-review`
  lets an operator record a real determination (cleared as a false
  positive, or escalated) without silently un-flagging it on the next
  sweep.
- **`HIT`** — a high-confidence match. Unlike every other signal in this
  document, this **blocks the action outright** rather than just
  flagging it: at merchant creation, the merchant is never created at
  all; at KYC submission, the submission is rejected. See
  [`merchants.md`](./merchants.md#step-1--identity-capture-and-sanctions-screening-at-creation)
  for the full onboarding-pipeline placement of this check.

**When it runs**: at merchant creation (using `legalName` if supplied,
falling back to the display `name` at *degraded* confidence if not —
see `merchants.md` for why that distinction is tracked rather than
treated as equivalent to a real legal name), again at KYC submission
(using the real `legalName`/`taxId` this time, which supersedes a
degraded-confidence result from creation), and on a **weekly scheduled
sweep** across every merchant not already `HIT` — a person or company
clean at onboarding can appear on a list later, and this is the
mechanism that catches that, the same "don't just check once" reasoning
[risk tiering's](#risk-tiering-chargeback-driven-reserves) daily sweep
already applies to chargeback history. Also runnable
on demand (`POST /admin/sanctions/run`), same dual scheduled/on-demand
shape as the risk-tiering and AML sweeps.

**What a `HIT` does *not* do automatically**: freeze ledger balances,
force a payout, or deactivate an already-onboarded merchant. Those are
consequential, hard-to-reverse actions this system deliberately leaves
to a human decision via existing tools (`PATCH .../status`,
`PATCH .../reserve-policy`) rather than an automated sweep taking them
unilaterally. What a `HIT` *does* do automatically going forward: block
new agent delegations for that merchant — see
[`merchants.md#sanctions-hit-and-agent-delegations`](./merchants.md#sanctions-hit-and-agent-delegations)
for why that's the one automatic consequence considered safe to wire up
without a human in the loop.

## Per-charge fraud-signal scoring (velocity/device-consistency signal)

All five signals above are evaluated **per merchant**, on a rolling
window or at onboarding. The sixth — velocity (device/IP/merchant seen
too often in a short window) plus a device-consistency check, combined
into `PaymentAggregate.calculateRiskScore()`'s `fraudSignals`
contribution before the PSP is ever called — is evaluated **per
charge** instead, and has enough of its own architecture (a dedicated
port/adapter, a resolver service, its own calibration exercise) to
warrant its own file: see
[`fraud-signal-scoring.md`](./fraud-signal-scoring.md).

## Not modeled

- **No connection between the signals.** A merchant with a run of
  ambiguous payments isn't automatically considered for risk-tier
  escalation, even though a pattern of failed PSP calls could plausibly
  correlate with other risk. Chargeback monitoring reaching `EXCESSIVE`
  doesn't automatically trigger risk-tier escalation or a termination
  decision either — a real acquirer's termination decision is usually
  triggered by crossing a monitoring-program threshold, but this system
  stops at flagging; connecting that flag to
  `MerchantService.terminateForCause()` (see
  [`merchants.md#account-termination-for-cause-and-the-match-report`](./merchants.md#account-termination-for-cause-and-the-match-report))
  is left as an operator's own judgment call rather than automated.
  They stay genuinely independent signals today.
- **Charge-time fraud scoring is rule-based velocity/device-consistency
  checks rather than an ML model.** `PaymentAggregate.calculateRiskScore()` is
  an amount/card-origin heuristic, plus (for an agent-initiated charge
  only) two agent-context signals — see
  [`future-directions.md`](./future-directions.md#agentic-payments) —
  plus, now, the velocity/device-fingerprint signal described above in
  "Per-charge fraud-signal scoring." None of this gates or routes a
  charge differently yet — see
  [`payment-lifecycle.md`](./payment-lifecycle.md) for what the score
  actually does today (recorded for visibility/audit). Risk-tiering and
  ambiguous-risk monitoring still don't feed into it, and it doesn't
  feed into them — three genuinely separate mechanisms, none of them
  one disguised as several. **The PSP's own risk signal (Stripe Radar's
  outcome, Adyen's fraudResult) is captured** — `PaymentEntity.pspRiskSignal`
  — but deliberately stored *alongside* the blended score rather than
  folded into it, for a different reason than you might expect given
  the above: it doesn't exist until *after* the PSP responds, so there's
  no way to fold a signal that doesn't exist yet into a score already
  computed and acted on before that point, without retroactively
  changing a value several existing callers already treat as final.
  Actually incorporating it into risk tiering or the approval threshold
  is real future work this plumbing pass deliberately left undone — same
  as cross-merchant *device*-fingerprint-ring detection beyond the raw
  velocity count, and the same card-testing/BIN-attack-style network
  analysis real-world processors run, neither of which this system
  attempts: these remain genuine structural gaps that the
  velocity/device-consistency work above leaves open.
