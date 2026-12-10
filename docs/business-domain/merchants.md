# Merchants: Onboarding, Trust & the Account Lifecycle

`Merchant` is the tenant model everything else in this system hangs off
of — every charge, dispute, payout, and agent delegation belongs to one.
This document is the "why" behind how a `Merchant` comes into existence
and how this platform's trust in it changes over time. It deliberately
doesn't repeat the API contract (see
[`../guide/api/merchants-and-auth.md`](../guide/api/merchants-and-auth.md))
or the technical mechanism (see
[`../technical/security-and-compliance.md`](../technical/security-and-compliance.md))
— both are cross-referenced throughout instead of duplicated.

## What a Merchant actually is

A `Merchant` is simultaneously three things, and keeping them distinct
matters for reasoning about the system correctly:

1. **A credential holder** — an API Key ID + Secret (login) and a
   per-merchant HMAC signing key (request authenticity). See
   [`../technical/secret-management.md`](../technical/secret-management.md)
   for how both are protected at rest.
2. **A configuration record** — fee rate, settlement currency, PSP
   entitlement, reserve policy, notification routing. Every one of
   these defaults to "no behavior change," so a merchant created before
   a given feature existed is never silently affected by it.
3. **A trust subject** — the thing this platform's risk, compliance, and
   sanctions posture is actually evaluated *against*, continuously —
   beyond just once at creation. Most of this document is about that third
   role, since it's the least visible from reading the entity's column
   list alone.

`merchantId` (business-facing, used in JWTs and ledger account IDs) and
the internal `uuid` primary key are deliberately different things — see
[`glossary.md`](./glossary.md) if the distinction isn't already familiar.

## Account types: PLATFORM and CONNECTED

Every merchant defaults to `PLATFORM` — a flat peer with no special
relationship to any other merchant. `CONNECTED` marks a sub-merchant
onboarded *under* a platform merchant, able to receive a portion of that
platform's charges directly (a "split") and get its own scheduled
payouts. This is deliberately **one level deep only** — a `CONNECTED`
merchant can't itself have connected accounts — the same platform/seller
shape Stripe Connect and Adyen for Platforms use, rather than an
arbitrary org tree. See
[`marketplace-and-payouts.md`](./marketplace-and-payouts.md) for the
full splits/payout mechanism.

This distinction matters for everything else in this document: a
`PLATFORM` merchant is usually a real, operating business integrating
directly; a `CONNECTED` merchant is someone *that business* is vouching
for by listing them on its marketplace. The two carry genuinely
different verification obligations, which is why onboarding below
branches on `accountType`.

## Onboarding: from `POST /admin/merchants` to a trusted, chargeable tenant

Onboarding isn't a single event — it's a short pipeline, and a merchant
can sit in an intermediate state (created, but not yet fully cleared)
for a real amount of time when a real verification provider is involved.

### Step 1 — Identity capture and sanctions screening, at creation

`POST /admin/merchants` accepts an optional `legalName`/`taxId` in
addition to the required display `name`. This isn't cosmetic: it's the
one piece of real-world identity this platform can check *before* any
money ever moves, and it exists specifically to support **sanctions/
watchlist screening**, which runs synchronously as part of merchant
creation itself — not a later, separate step:

- A confirmed match against a real sanctions list (`HIT`) **blocks
  creation outright** — the merchant, its API key, and its HMAC secret
  are never created. This is deliberately the one onboarding check in
  this system that isn't "create now, gate something later" — screening
  who you're doing business with at all is a legal obligation
  independent of whether that party ever gets to charge or receive a
  payout. See
  [`compliance-and-security.md`](./compliance-and-security.md#sanctionswatchlist-screening-who-this-platform-is-legally-required-to-refuse)
  for the regulatory framing and
  [`risk-and-fraud.md`](./risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening)
  for the full mechanism (match confidence tiers, periodic re-screening,
  notification, manual review).
- A lower-confidence fuzzy match (`POTENTIAL_MATCH`) does **not** block
  creation — common names produce false positives, and refusing every
  ambiguous match would refuse real merchants over coincidence. The
  merchant is created normally, flagged for a human to clear or confirm.
- If `legalName` is omitted (still allowed — it's optional rather than required,
  since not every integration is ready to supply it at signup), screening
  falls back to the display `name` and the result is recorded at
  *degraded* confidence — good enough to catch an obvious, exact-name
  match, never a substitute for a real legal name once one is available.
  Submitting a `legalName` later (KYC submission, or a dedicated update)
  re-screens at full confidence and supersedes the degraded result.

`POST /admin/merchants` (and `PATCH /admin/merchants/:id/tax-country`
afterward) also accepts an optional `country` (ISO 3166-1 alpha-2) —
this merchant's own tax residency/registration, deliberately a
*separate* field from `kybCountry` below. KYB is CONNECTED-only, so a
`PLATFORM` merchant (the common case — every merchant is one by
default) would otherwise have no jurisdiction field at all.
`TaxForm1099KService`'s annual sweep (see
[`compliance-certification-roadmap.md#1099-k-information-return-reporting`](../technical/compliance-certification-roadmap.md#1099-k-information-return-reporting))
only evaluates merchants with this set to `US`, excluding — never
assuming non-US for — a merchant that's never set it.

### Step 2 — KYC, for CONNECTED merchants only

A `CONNECTED` merchant additionally needs `POST
/admin/merchants/:id/kyc/submit` (`{ legalName, taxId }`) before its
payouts — not its charges — can be transferred. See
[`marketplace-and-payouts.md#connected-account-kyc`](./marketplace-and-payouts.md#connected-account-kyc)
for why payouts and charges are gated independently, and for the
real-async-provider mechanism (`KYCProviderPort`). The `legalName`
submitted here also re-screens sanctions at full confidence — a
`CONNECTED` merchant that only ever supplied a display name at creation
gets its degraded-confidence screening result upgraded the moment real
KYC data exists.

### Step 3 — KYB, for CONNECTED merchants only

KYC confirms an *individual's* identity, a different thing entirely
from the *business* itself —
company registration, tax ID validity, or who actually owns/controls it
(UBO). `POST /admin/merchants/:id/kyb/submit` (`{ legalName, taxId,
country, beneficialOwners? }`) answers that separate question, via the
same real-provider pattern KYC uses (`KYBProviderPort`, its own
`MockKYBProviderAdapter`/`PersonaKybProviderAdapter`, its own
`POST /webhooks/kyb` decision callback with a distinct signing secret
from KYC's). `kybStatus` is tracked entirely independently of
`kycStatus` — a merchant can be `kycStatus: 'VERIFIED'` (the individual
checks out) while `kybStatus` is still `NOT_STARTED` (the business
itself was never separately verified), because those genuinely are two
different questions with two different answers.

**KYB does not gate payouts the way KYC does** — a deliberate scope
limit rather than an oversight. Wiring a *second* verification into
the same
payout gate KYC already uses would conflate "should this specific
transfer be held" (KYC's job) with "is this a business we've fully
underwritten" (a broader question this pass doesn't try to answer yet).
KYB is captured and exposed as underwriting data for a human (or a
future automated policy) to act on — the same "visibility first,
automation later" posture `ambiguousRiskFlagged` already established
for a different signal. Real underwriting decisions (reserve policy,
payout limits) still depend on `MerchantEntity` fields an operator sets
largely by hand (MCC code, reserve basis points) until that wiring is
built.

The submitted `legalName` also re-screens sanctions at full confidence,
same as KYC submission — see
[`risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening`](./risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening).
**Beneficial-owner data is not itself screened yet** — only the
business's own `legalName` is — screening each UBO individually against
the sanctions list is a real next step this pass doesn't take.

**Retention for beneficial-owner data is an open question.**
`kybBeneficialOwners` stores names and ownership percentages — real PII
this codebase's own data-retention policy doesn't yet have a documented
answer for (see
[`../compliance/data-retention.md`](../compliance/data-retention.md)).
This pass captures the data a real KYB flow needs; deciding how long to
keep it is a compliance decision this document can't settle
unilaterally as an engineering one.

## Trust isn't decided once — five independent signals, evaluated continuously

Once a merchant exists, this platform keeps evaluating it against five
genuinely independent signals. They're deliberately not merged into one
score — a fraud signal, a network-compliance signal, a PSP-reliability
signal, an AML signal, and a legal sanctions signal answer different
questions, and conflating them would make each individually less
legible to whoever has to act on it. See
[`risk-and-fraud.md#why-two-separate-signals-not-one-risk-score`](./risk-and-fraud.md#why-two-separate-signals-not-one-risk-score)
for the fuller argument, which extends to all five, beyond the
original two.

| Signal | Question it answers | Automated action | Re-evaluated |
|---|---|---|---|
| **Risk tiering** ([`risk-and-fraud.md`](./risk-and-fraud.md#risk-tiering-chargeback-driven-reserves)) | How much of this merchant's money should sit in reserve, given its chargeback history? | Adjusts `reserveBps`/`reserveHoldDays` automatically, both up and down | Daily sweep |
| **Chargeback-monitoring-program observation** ([`risk-and-fraud.md`](./risk-and-fraud.md#chargeback-monitoring-program-observation-network-compliance-signal)) | Is this merchant's dispute rate high enough to risk a real Visa VDMP/Mastercard ECP network penalty? | Flags `chargebackMonitoringTier` and notifies, both up and down; never touches the reserve | Daily sweep |
| **Ambiguous-risk monitoring** ([`risk-and-fraud.md`](./risk-and-fraud.md#ambiguous-risk-monitoring-psp-reliability-signal)) | Is this merchant's traffic hitting an unusual rate of PSP-outcome ambiguity? | Visibility flag only, auto-clears after a quiet period | Inline, on each incident |
| **AML review observation** ([`risk-and-fraud.md`](./risk-and-fraud.md#aml-review-observation-high-industry-hard-decline-signal)) | Is a `HIGH`-industry merchant racking up hard-declines fast enough to warrant a human look? | Visibility flag + real-time notification, no auto-clear | Inline, on each hard decline |
| **Sanctions screening** ([`risk-and-fraud.md`](./risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening)) | Has this merchant (or its legal name) since appeared on a sanctions list it wasn't on at onboarding? | `HIT` is a hard block on *new* delegations (see below); does not retroactively freeze existing activity — that's a manual decision | Weekly sweep + on demand |

Four of the five (risk tiering, chargeback monitoring, ambiguous-risk,
AML review) share an explicit **"manual input pauses automation"**
posture: an operator's manual override (`PATCH .../reserve-policy`,
`.../chargeback-monitoring`, `.../ambiguous-risk`, `.../aml-review`)
flips that signal's own `*AutoManaged` flag to `false` and it sticks
until the operator explicitly re-enables it. Sanctions screening
doesn't have this override concept in the same shape — a `HIT` is a
factual claim about a real external list, a different kind of thing
from a judgment call an operator's local override should silently
paper over; instead it's resolved via `PATCH .../sanctions-review`,
which records who reviewed it and why (false positive vs. confirmed)
without touching whether the next scheduled re-screen still runs.

## Sanctions HIT and agent delegations

`DelegationEntity.agentName` (e.g. `"inventory-restock-bot"`) is a
merchant-chosen label for a piece of software, a different thing
entirely from a legal identity —
screening it against a sanctions list the way a person's or a
company's name is screened would be meaningless. Instead, a merchant
whose `sanctionsScreeningStatus` is `HIT` cannot have *new* delegations
created at all — `DelegationService.createDelegation()` checks the
parent merchant's status before issuing an agent token. This is the same
shape as KYC gating payouts rather than charges: the restriction attaches
to the *capability a known-bad state shouldn't extend*, rather than
to an identity that was never the actual subject of the check. See
[`compliance-and-security.md#agentic-payments-delegation-scope-as-a-liability-limiting-decision`](./compliance-and-security.md#agentic-payments-delegation-scope-as-a-liability-limiting-decision)
for the broader delegation liability framing.

## Account termination for cause and the MATCH report

Every other action in this document either creates trust (onboarding)
or reduces it incrementally (the five signals above). Termination for
cause is the one genuinely terminal action: an acquirer deciding this
merchant can no longer process at all, and reporting that decision to
the rest of the industry. Real card networks run exactly this
mechanism — Mastercard's MATCH ("Member Alert To Control High-risk
Merchants") file — and an acquirer that terminates a merchant for
fraud, laundering, or excessive chargebacks is contractually obligated
to file a report into it, beyond just deactivating the account quietly.

**`POST /admin/merchants/:id/terminate-for-cause`** (`{ reasonCode,
reason }`) is the one way to reach this state. `reasonCode` must be
one of a real Mastercard MATCH reason code's six values — Laundering,
Excessive Chargebacks, Fraud Conviction, Bankrupt, Merchant Collusion,
Illegal Transactions (`match-reason-code.ts` — an illustrative subset of
Mastercard's published list, trimmed to the grounds this codebase's
own existing signals can plausibly justify, rather than the full
published taxonomy). `reason` is free text, required and audited, same
posture as every other manual override in this document.

**This is deliberately distinct from `PATCH .../status`'s ordinary
deactivation.** Both end up setting `isActive: false`, but only
termination-for-cause sets `matchTerminatedForCause`, records the
reason code, and files the MATCH report — a merchant that simply
closes its own account, or gets suspended for an unrelated operational
reason, was never terminated *for cause* and has nothing to report.

**The MATCH filing is a separate step from the termination decision,
by design.** The termination itself — deactivation, session
revocation, the reason-code record — is persisted first and
unconditionally. Filing the report with the (necessarily mocked, like
every other external network integration in this codebase)
`MatchReportingPort` happens afterward, in a failure-tolerant path: if
the filing call fails, the termination still stands, and
`matchReportedAt` simply stays null until
`POST /admin/merchants/:id/match/report` retries it. A reporting-API
outage should never be able to undo an already-correct termination
decision.

**What this does not do automatically**: nothing connects chargeback
monitoring reaching `EXCESSIVE` (or any other signal above) to this
endpoint. A real acquirer's termination decision is usually triggered
by a monitoring-program threshold being crossed, but deciding to pull
that trigger is left to an operator's judgment — see
[`risk-and-fraud.md#not-modeled`](./risk-and-fraud.md#not-modeled).

## Fee model, settlement, and PSP entitlement (briefly — see the dedicated docs)

Three more per-merchant configuration axes exist and are covered in
full elsewhere, cross-referenced here only for completeness of "what a
Merchant actually configures":

- **Fee rate** — flat `platformFeeBps`, optionally superseded by
  volume-based tiers. See
  [`fee-model.md`](./fee-model.md#platform-fee-rate).
- **Settlement currency** — which currency a charge's ledger entry
  settles in, if different from the charged currency. See
  [`fx-conversion.md`](./fx-conversion.md).
- **PSP entitlement** — which PSPs (`STRIPE`/`ADYEN`) a merchant's
  charges may route through at all, on top of smart routing's own
  PSP selection. See
  [`ledger-and-settlement.md#smart-psp-routing`](./ledger-and-settlement.md#smart-psp-routing).

## Notification configuration: one channel per event family, deliberately

Disputes, subscriptions, and AML-review flags each have their own
independent `*NotificationChannel`/`*NotificationTarget` pair
(`EMAIL`/`SLACK`/`WEBHOOK`), and sanctions screening follows the same
shape rather than sharing one of the existing three. The reasoning is
consistent across all of them: a merchant might reasonably want, say,
Slack for disputes and a webhook for sanctions hits — these are
different audiences (support/ops vs. compliance) inside the same
merchant organization, and forcing one shared channel would mean
someone's actionable alert gets buried in someone else's noisy channel.
Ambiguous-risk monitoring is the deliberate exception — it's silent by
design (see [`risk-and-fraud.md`](./risk-and-fraud.md#ambiguous-risk-monitoring-psp-reliability-signal)),
a choice rather than an oversight.

## Merchant directory: list, detail, pagination

`GET /admin/merchants` existed from the start as a single, unfiltered,
unbounded listing — every merchant, every call, no limit. That was fine
at onboarding-era merchant counts; it stopped being fine once this
project's own e2e history alone had accumulated thousands of merchant
rows (confirmed rather than assumed — see
`docs/technical/tests/load-testing.md` Finding #9, including a real
`pg-pool` connection-timeout failure under concurrent load against the
unbounded path, beyond just a slower response).

**The fix had to be additive rather than a silent default change.** The
obvious fix — default to a filtered, paginated page — would have broken
every existing caller (14 e2e spec files, 24 call sites, counted
directly) that
calls `GET /admin/merchants` with zero params and expects literally
everything back, no limit. So the endpoint branches: **zero params**
keeps the exact original behavior (unbounded, `createdAt` descending);
**any param** (`merchantId`/`accountType`/`kycStatus`/`isActive`/
`afterId`/`limit`) switches to the new filtered, keyset-paginated path.
Existing callers are unaffected; new callers (or the zero-param path's
future callers, once migrated) get the fix.

**The pagination cursor is `merchantId`, instead of the internal `id`.** This
system already had five keyset-paginated query methods
(`MerchantService.findActiveAutoManagedBatch()` and four siblings,
each backing a different scheduled sweep), all cursoring on the
internal UUID primary key `id`. That works for them because they
operate on `MerchantEntity[]` directly inside a server-side loop — the
loop always has `.id` on hand to pass into the next query. It does
*not* work for an HTTP-facing list a client pages through one request
at a time: `MerchantSummaryDto` (what every merchant-admin response
actually returns) never exposes the internal `id` at all, only the
business-facing `merchantId` — a client would have no field to read
back as the next page's `afterId`. `merchantId` is equally valid as a
cursor (`merchant.entity.ts`'s `@Index(['merchantId'], { unique: true })`
— unique and indexed, same as `id`), so the new admin-list method
cursors on that instead.

**The five existing sweep methods were refactored too, instead of being left as
five copies next to a sixth.** All five had the exact same three lines
(`andWhere cursor > :after`, `orderBy cursor ASC`, `take(limit)`)
duplicated with only the cursor column and the preceding filter
differing — never previously extracted. Adding a sixth copy for the
new admin list, rather than finally extracting the shared shape (now
parameterized over which column is the cursor), would have left the
codebase with one shared helper used once and five near-identical
copies still sitting next to it. Since this touches query logic shared
by `RiskTieringService`/`ChargebackMonitoringService`/
`SanctionsScreeningSweepService`/`MerchantStatementService`/
`TaxForm1099KService`'s own scheduled sweeps, their full existing e2e
coverage was re-run after the refactor, beyond just the new endpoint's own
tests.

**`GET /admin/merchants/:merchantId` deliberately does not reuse
`findByMerchantId()`.** That existing method hardcodes
`isActive: true` — fine for its real callers (request-time guards that
should never consider a terminated merchant), wrong for an admin detail
lookup, where looking up a *terminated* merchant's record is exactly
the point. It reuses `getOrThrow()` instead — the same lookup already
behind 10+ existing admin mutation endpoints (`updateFeeRate`,
`terminateForCause`, ...), which never filtered on `isActive` and
already throws the established `MERCHANT_NOT_FOUND` 404.

**`isActive` filtering on the list defaults to `true`, overridable —
no extra permission check needed.** `MerchantAdminController` is
`@Roles(UserRole.ADMIN)` only at the class level already (no
`OPERATOR`, unlike several other admin controllers in this codebase) —
restricting the `isActive` override to ADMIN falls out of the existing
route-level role guard for free.

**Operational notes** (`operationalNotes`/`operationalNotesUpdatedBy`/
`operationalNotesUpdatedAt`, set via
`PATCH :merchantId/operational-notes`) fill a gap discovered while
building the above: this system had no field anywhere for the
genuinely-needed-but-not-business-logic context an operator
accumulates about a merchant relationship — who the account contact
is, what special terms were negotiated, past known issues. Deliberately
one free-form text field, instead of separate structured categories (contact/
terms/incident) — same "minimize scope now, add structure later only if
a concrete need shows up" posture as the legal-hold field in
`../compliance/data-retention.md`. The "who/when" audit pair follows
the same naming convention as the existing `sanctionsReviewedBy`/
`sanctionsReviewedAt` — not a new style introduced for this.

## Credentials and sessions (cross-reference only)

API key rotation, HMAC key rotation, MFA enforcement for `ADMIN`-role
callers, and merchant-wide session revocation are all part of the
`Merchant` lifecycle but are security mechanisms rather than
business-domain decisions — see
[`../technical/security-and-compliance.md`](../technical/security-and-compliance.md)
for JWT revocation and MFA, and
[`../technical/secret-management.md`](../technical/secret-management.md)
for how the API key secret and HMAC key are stored.
