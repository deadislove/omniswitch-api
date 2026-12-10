# Business Domain

What this system does, in payments-industry and business terms —
independent of NestJS, TypeORM, or any other implementation detail.
Read this if you're trying to understand *why* a payment behaves the
way it does, or you're new to payments domain concepts generally. For
*how* the system is built, see [`../technical/`](../technical/)
instead; for a guided onboarding path through both, see
[`../guide/`](../guide/).

## Merchants

- [`merchants.md`](./merchants.md) — what a `Merchant` is, PLATFORM vs.
  CONNECTED account types, the onboarding pipeline (identity capture,
  sanctions screening, KYC), the five independent trust signals
  evaluated over a merchant's lifetime, and account termination for
  cause (Mastercard MATCH reporting)

## Core payment flow

- [`payment-lifecycle.md`](./payment-lifecycle.md) — the payment state
  machine, what triggers each transition, idempotency, and real
  PSD2/EMVCo SCA exemption claims (low-value, TRA, MIT)
- [`fee-model.md`](./fee-model.md) — platform fee-rate calculation,
  PSP interchange-cost reconciliation, and real interchange rate
  qualification/downgrade
- [`fx-conversion.md`](./fx-conversion.md) — cross-currency merchant
  settlement, refund/dispute FX replay, presentment currency
- [`ledger-accounting.md`](./ledger-accounting.md) — the double-entry
  bookkeeping model, the Outbox pattern that publishes it reliably, and
  the periodic merchant statement packaged from it
- [`ledger-and-settlement.md`](./ledger-and-settlement.md) — smart PSP
  routing, PSP-cost reconciliation, merchant risk tiering & reserves
- [`bnpl.md`](./bnpl.md) — buy-now-pay-later (Klarna) as its own
  mechanism with its own settlement rail, lifecycle, and fee model,
  distinct from a card charge

## Disputes & risk

- [`disputes.md`](./disputes.md) — the dispute state machine,
  representment, and the auto-decision policy that decides whether
  this platform contests one automatically
- [`risk-and-fraud.md`](./risk-and-fraud.md) — the six independent
  signals this platform tracks: reserve-driving risk tiering, Visa
  VDMP/Mastercard ECP chargeback-monitoring-program observation,
  ambiguous-payment (PSP-reliability) monitoring, AML review
  observation, sanctions/watchlist screening (all per-merchant), and
  per-charge fraud-signal scoring (its own file, see below)
- [`fraud-signal-scoring.md`](./fraud-signal-scoring.md) — the one
  signal from the list above evaluated per-charge rather than
  per-merchant: velocity (device/IP/merchant seen too often in a short
  window) plus a device-consistency check, folded into `riskScore`
  before the PSP is ever called, including the synthetic-data
  calibration exercise and its real findings

## Marketplace & recurring billing

- [`marketplace-and-payouts.md`](./marketplace-and-payouts.md) —
  marketplace splits, payout scheduling, connected-account KYC gating,
  and the instant payout rail as a real, per-payout/per-merchant choice
- [`subscriptions.md`](./subscriptions.md) — the subscription state
  machine, how billing/dunning/crash-recovery/plan catalog &
  proration/trial-verification work, and what's still simplified

## Compliance & what's next

- [`compliance-and-security.md`](./compliance-and-security.md) — why
  PCI DSS tokenization, AML/KYC payout gating, and agentic-payment
  delegation scope are business decisions first, engineering choices
  second; also covers network tokenization (Visa VTS / Mastercard MDES)
  as a different, lower layer than PCI-scope tokenization, and wallet
  (Apple Pay/Google Pay) as a different authentication flow surfaced
  as a signal
- [`future-directions.md`](./future-directions.md) — business
  capabilities written in domain language rather than implementation
  terms: marketplace splits, subscriptions, risk tiering/reserves,
  dispute resolution policy, cross-border settlement, and agentic
  payments all have a real mechanism built now — this covers what's
  still only partly done in each, plus the business framing throughout;
  also tracks debit network routing (Durbin Amendment / Regulation II)
  as a pre-launch business action item rather than an engineering gap

## Client SDKs

- [`sdk/`](./sdk/) — why this platform ships first-party clients
  (Node, Java, .NET, Python, Rust, Go) rather than relying on API
  documentation alone

## Reference

- [`glossary.md`](./glossary.md) — domain terms as used in this
  codebase specifically
