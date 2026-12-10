# Regulatory Compliance & Information Security

This describes *why* compliance and security requirements shaped several
domain-model decisions in this system — written for someone reasoning
about the business rather than auditing the code. For the technical/audit-ready
detail this document deliberately doesn't repeat, see:

- [`../technical/security-and-compliance.md`](../technical/security-and-compliance.md) —
  JWT revocation design, the full PCI DSS scope/gap assessment
- [`../technical/compliance-certification-roadmap.md`](../technical/compliance-certification-roadmap.md) —
  the SOC 2 certification path, and a real ASV-scan/penetration-test
  budget
- [`../compliance/data-retention.md`](../compliance/data-retention.md) —
  AML record-keeping: what's kept, for how long, and how to configure it
  for a real jurisdiction

## Why this belongs in the domain model, beyond just the security layer

A payment gateway's core product *is* trust — an acquiring bank or card
network can revoke a platform's ability to process cards at all over a
compliance failure, independent of whether the underlying software bug
was ever exploited. That's a different, harsher failure mode than most
software has: "we'll patch it" isn't always available once a network
partner has already pulled the relationship. Several decisions in this
codebase that read as pure engineering choices are actually regulatory
decisions wearing engineering clothes — this document is about making
that connection explicit.

## PCI DSS: the tokenization decision is a business decision

The single biggest compliance-driven design decision in this system is
that it **never receives a raw card number at all** — `cardToken`/
`paymentMethodId` are opaque references produced by client-side
tokenization (Stripe.js, Adyen Web Components) — never something this
backend unwraps. Architecturally this looks like "use the PSP's
SDK"; from a business/compliance standpoint it's the decision that
determines which PCI DSS Self-Assessment Questionnaire tier this
platform can even claim — the lightest tiers (SAQ A / SAQ A-EP) are
reserved specifically for merchants who never touch cardholder data
themselves. Landing in scope for a heavier SAQ tier (or a full Report on
Compliance) is a materially larger, ongoing audit burden — this decision
was made once, at the architecture level, specifically to avoid that.

**What this means for an integration partner**: any merchant integrating
with this platform inherits this same scoping benefit *only if their own
frontend* also never touches raw card data — whether a specific
integration lands on SAQ A vs. SAQ A-EP depends on how *that merchant's*
frontend embeds the tokenization widget, a decision this backend can't
make on their behalf. That's a real integration-contract implication,
beyond just an internal engineering note.

## Network tokenization: a different, lower layer than PCI tokenization

The tokenization above is about this backend never touching a raw PAN —
a PCI-scope decision. Real card networks separately support replacing
the PAN itself with a **network token** (Visa Token Service /
Mastercard MDES): a device/merchant-bound surrogate the network keeps
in sync when the underlying card expires or gets reissued, reducing
fraud liability versus a raw PAN since the network vouches for the
binding. This happens *underneath* whatever opaque `cardToken`/
`paymentMethodId` this platform ever sees — a wallet (Apple Pay/Google
Pay) or an on-file card can be network-tokenized or not, independent of
whether this backend's own PCI scoping decision above applies, since
that decision is about this backend never seeing a PAN either way.

`PSPChargeResponse.networkTokenized` surfaces whether a given
authorization actually used one, read from the PSP's own response —
same "ingest the PSP's own signal" pattern as `pspRiskSignal`, rather
than something this platform computes or decides. Real Stripe always
populates this (`payment_method_details.card.network_token.used`,
explicitly `true` or `false`); real Adyen only does when the merchant
account opted into "Network token bin and summary for tokenised
payments," so `undefined` for an Adyen-routed charge means "the PSP
never told us either way," not a confirmed `false` — see that field's
own docblock in `psp-adapter.port.ts` for the exact per-PSP wire shape.
See `fee-model.md`'s interchange section for why this also connects,
if only loosely, to a transaction's qualified interchange rate.

## Wallet payment methods: a different authentication flow, surfaced as a signal

Apple Pay/Google Pay are a different authentication/cryptogram flow
from a typed-in card — device-level biometric/passcode authentication
plus a device-specific cryptogram, rather than a PAN and CVV a
cardholder can type into any form — with a genuinely higher real-world
authorization rate as a result. This platform doesn't run that flow
itself (no frontend to collect a wallet payment through); the same
opaque `cardToken`/`paymentMethodId` this platform already treats as
PCI-out-of-scope could already carry a wallet-sourced token without a
code change.

`PSPChargeResponse.paymentMethodType` surfaces whether a given
authorization actually came from a wallet, read from the PSP's own
response — same "ingest the PSP's own signal" posture as
`networkTokenized` above, rather than something this platform computes. Real
Stripe exposes this one level up from the network-token field read
above (`payment_method_details.card.wallet`, present only for an
actual wallet charge); real Adyen exposes it at the top-level
`paymentMethod.type` (`'applepay'`/`'googlepay'` vs. `'scheme'`) with
no merchant-account opt-in gate the way `networkTokenized` has — see
that field's own docblock in `psp-adapter.port.ts` for the exact
per-PSP wire shape. Deliberately *not* fed into
`PaymentAggregate.calculateRiskScore()` despite being a genuinely
lower-risk signal: that method runs before the PSP is ever called (to
decide 3DS/SCA routing), while this is only known from the PSP's
response — the same timing gap that already keeps `networkTokenized`
out of risk scoring too. Stored and surfaced on `GET /payments/:id`
only.

## AML/KYC: why payouts are gated and charges aren't

A marketplace platform routing money to connected sellers has a real
regulatory obligation most single-merchant payment processors don't:
knowing who it's actually paying. `MerchantEntity.kycStatus` gates
whether a `CONNECTED` merchant's payout can be *transferred* — but
deliberately **not** whether that merchant can be a split recipient and
accumulate ledger credit in the first place. That split (mirroring real
Stripe Connect's `charges_enabled`/`payouts_enabled` distinction) is
itself a compliance-shaped decision: the regulatory obligation is about
*moving money to* an unverified party, a different thing entirely from
*crediting an internal ledger entry* to one — conflating the two would block legitimate platform
operation (a seller listing products, accumulating sales) over a
requirement that only actually applies at the moment money would
actually leave the platform. See
[`risk-and-fraud.md`](./risk-and-fraud.md) and
[`marketplace-and-payouts.md`](./marketplace-and-payouts.md#connected-account-kyc)
for the mechanism.

## Sanctions/watchlist screening: who this platform is legally required to refuse

`KYCProviderPort.verify()` answers "is this business who it says it
is" — a genuinely different question from "is this business, or the
individual behind it, on a list this platform is legally required to
refuse to do business with at all." Sanctions/watchlist screening
(`SanctionsScreeningPort`) answers the second question, and it's a
distinct check for a reason that matters beyond neatness: it runs
**before** KYC even applies, at merchant creation itself, for both
`PLATFORM` and `CONNECTED` merchants — a legal screening obligation
applying to every merchant, connected or not.

A confirmed match blocks onboarding outright — more than just a
downstream capability like payouts. This is deliberately *not* KYC-shaped: "create
the account but hold back one capability" (what KYC does — see
[`marketplace-and-payouts.md#connected-account-kyc`](./marketplace-and-payouts.md#connected-account-kyc))
is the right posture for a merchant that's merely unverified yet; it's
the wrong one for a party this platform isn't legally allowed to
transact with at all. See
[`../guide/api/merchants-and-auth.md`](../guide/api/merchants-and-auth.md)
for the endpoint contract and
[`risk-and-fraud.md`](./risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening)
for the full mechanism, including why a fuzzy/low-confidence match is
handled very differently from a confirmed one.

## Agentic payments: delegation scope as a liability-limiting decision

`Delegation`/`SpendPolicy` (see
[`future-directions.md`](./future-directions.md#agentic-payments)) look
like an authorization feature, but the *narrowness* of what they grant
is a deliberate liability decision: an agent's JWT is accepted on
exactly one route, carries a hard spend ceiling enforced *before* a PSP
is ever called, and is revocable in real time. Each of those specifically
bounds what damage a compromised or misbehaving agent credential can do
— the same reasoning a real business would apply before letting
autonomous software hold *any* purchasing authority, treated here as a
liability safeguard rather than a technical nicety. **What this doesn't yet answer**: if an agent makes an incorrect
purchase, who is actually liable for resolving it — the platform, the
merchant, or whoever operates the agent? This is a genuinely unresolved
question industry-wide that this project can't settle unilaterally; the audit trail (`delegationId`/`initiatedBy` on every
agent-initiated payment) is the building block a real liability
framework would need — it doesn't answer the question itself.

## Cross-border: what "compliance" doesn't cover here

[`fx-conversion.md`](./fx-conversion.md#fx-conversion-merchant-settlement-currency)
covers the FX mechanism; from a regulatory-scope standpoint, the honest
gap is **VAT/tax handling isn't modeled at all** — charging a customer
in another country's currency, correctly, is a *financial* problem this
system solves; charging them the *tax* a real cross-border sale in that
jurisdiction would owe is a *legal* problem this system doesn't attempt,
and is arguably out of scope for a payment gateway to solve itself
(usually delegated to a specialized tax-calculation service in a real
deployment) — but the domain model would still need a place to record
what was charged and why, which doesn't exist today.

## Information security, in terms of what it actually protects against

The technical mechanisms (JWT revocation, HMAC request signing, Vault
Transit envelope encryption for `hmac_secret`) are documented in full in
[`security-and-compliance.md`](../technical/security-and-compliance.md).
Framed in business terms instead of mechanism terms:

- **JWT revocation existing at all** is what makes "we deactivated a
  compromised merchant credential" actually mean something within the
  hour instead of within whatever the token's remaining natural lifetime
  happens to be — the gap between those two is exactly the exposure
  window a real incident response plan gets measured against.
- **HMAC request signing** is what stops a leaked bearer token alone
  from being sufficient to move money — a second, separate secret has to
  also leak for a stolen JWT to be actionable. For agentic payments
  specifically, this is scoped per-delegation rather than shared with
  the merchant's own secret — a compromised agent credential can't be used
  to forge a request *as the merchant*.
- **Envelope encryption for `hmac_secret`** means a database-only
  compromise (a leaked backup, an over-privileged read replica credential)
  yields only ciphertext, never a usable signing key — the actual signing
  material only ever exists in plaintext briefly, in memory, at
  creation/rotation/verification time.

None of this is presented as "this system is secure" — see
`security-and-compliance.md`'s own honest gap list (plaintext
`JWT_SECRET`/DB credentials, dev-mode Vault) for what these mechanisms
*don't* yet close. The point here is narrower: each mechanism above
exists because it closes one specific business risk, independent of
whether "security" is generically good practice.
