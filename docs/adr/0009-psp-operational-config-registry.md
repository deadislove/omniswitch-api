# ADR-0009: A generalized registry for PSP operational config, instead of a one-off Account Updater flag

## Status

Accepted

## Context

Adyen's Real Time Account Updater — the mechanism that keeps a
merchant's on-file card current after a reissue or replacement — isn't
something this platform can enable through Adyen's API. It's turned on
by asking Adyen's support team to enable it and configuring which
fields to receive in the Customer Area (see
[`../business-domain/subscriptions.md`](../business-domain/subscriptions.md#card-account-updater-visa-vau--mastercard-abu--why-dunning-doesnt-need-to-change)).
Stripe's equivalent, Automatic Card Updates, is the opposite shape — a
background service with no enablement step this platform participates
in at all, surfaced purely as a `payment_method.automatically_updated`
webhook.

So there's a real asymmetry to track for Adyen specifically: whether
Account Updater has been requested, who at Adyen's support org is the
contact, when it was last confirmed as actually enabled. Before this,
that kind of state — true of the PSP *account*, arranged outside any
API this platform calls — had nowhere to live except tribal knowledge:
an email thread, a support ticket, someone's memory of a phone call.
`PSPProvider` already reserves `PAYPAL`/`CHASE` for PSPs with no
adapter yet, so Account Updater was never going to be the last
operational item in this category — the question was whether to solve
for it alone or for the shape of problem it represents.

## Decision

Built `PspOperationalConfig` as a registry keyed on `(pspProvider,
feature)` — not a field on `MerchantEntity`, not a single
Adyen-specific flag — with `status` (`NOT_REQUESTED` / `REQUESTED` /
`ENABLED` / `DISABLED`), `contactReference`, `notes`,
`lastVerifiedAt`, and a mandatory `updatedBy`/`updatedAt` audit trail.
`feature` is a free-text string rather than a closed enum, so the next
operational item a PSP relationship produces doesn't require a code
change to the key space — only a new row.

The key is `(pspProvider, feature)`, not `pspProvider` alone, because a
single PSP accumulates more than one such item over time — collapsing
them to one row per PSP would mean one feature's status overwrites
another's the next time either changes.

It's exposed through an admin-only REST surface
(`GET`/`PATCH /admin/psp-operational-config/:pspProvider/:feature`,
`ADMIN`/`OPERATOR` roles only) rather than a config file or
environment variable, because the thing being tracked isn't a
deployment-time constant — it's the live progress of an external,
human-mediated process (`NOT_REQUESTED → REQUESTED → ENABLED`) that an
operator needs to update the moment Adyen's support team confirms it,
without waiting for a redeploy.

Scope is deliberately narrow: this registry is for PSP-account-level
state arranged *outside* any API this platform calls. Stripe's
Automatic Card Updates doesn't get a row here, because there's no
enablement step to track — `WebhookProcessingService.
handleStripeEvent()`'s `payment_method.automatically_updated` handler
is visibility-only (emits `payment_method.auto_updated` per affected
subscription; never writes `paymentMethodId` or any dunning field),
which is a webhook-handling concern, not an operational-config one.

## Consequences

**What this buys**: the next PSP-account-level item arranged through a
support channel — for Adyen, Stripe, or a `PAYPAL`/`CHASE` adapter not
yet written — gets a row in an existing table and two existing
endpoints, with audit trail for free, instead of a new aggregate, a
new migration, and a new controller each time. The first real record
this registry holds (`pspProvider=ADYEN`,
`feature=ACCOUNT_UPDATER_REAL_TIME`, `status=NOT_REQUESTED`) is also
the registry's own proof of concept — the `status` field is the sole
place this business action's progress is recorded, with no second
place for it to drift out of sync with.

**What this costs**: `feature` being free text means there's no
compile-time guard against a typo creating a second, silently
divergent row instead of updating the existing one (`ACCOUNT_UPDATER_REALTIME`
vs. `ACCOUNT_UPDATER_REAL_TIME` would coexist, not collide). That's a
deliberate trade against the alternative of a closed enum needing a
code change and deploy for every new `(PSP, feature)` pair — acceptable
while the number of tracked items stays small and admin-entered, worth
revisiting if this registry ever grows past a handful of rows per PSP.

## Alternatives considered

- **A one-off boolean on `MerchantEntity`** (e.g.
  `adyenAccountUpdaterEnabled`): wrong both in shape and in ownership —
  Account Updater enablement is a property of this platform's one
  Adyen account, not of any individual merchant, so attaching it to
  `MerchantEntity` would either duplicate the same value across every
  merchant row or require an arbitrary "which merchant owns this flag"
  choice that doesn't correspond to anything real.
- **A static config value** (env var or `.env`-backed service, the
  shape `SurchargeConfigService` uses for its per-PSP caps): wrong fit
  because surcharge caps are deployment-time constants that change at
  the pace of legislation — a redeploy per change is acceptable there.
  Account Updater's status changes based on the live progress of an
  external support interaction that an operator needs to record the
  moment it happens, and needs a `contactReference`/audit trail that a
  bare env var has no room for.
- **Poll Adyen's API for current Account Updater status** instead of
  an operator-maintained registry: not available — Adyen's own
  enablement path for this feature is a support-channel request, not
  an API call, so there is no live endpoint to poll. The registry has
  to be the source of truth itself, kept current by whoever actually
  talks to Adyen's support team.
