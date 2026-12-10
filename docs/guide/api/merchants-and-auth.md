# Merchants & Auth API

Source: `auth.controller.ts`, `merchant-admin.controller.ts`. Read
[`business-domain-guide.md`](../business-domain-guide.md#1-what-this-system-actually-is)
for what a `Merchant` actually configures.

---

## Auth (`/auth`)

### `POST /auth/token`

Exchanges an API Key ID + Secret for a JWT. The only way to obtain a
token — everything else in this API requires one.

- **Public** (no auth required to call this one)
- **Rate limit**: stricter than normal (credential-guessing target),
  configurable via `AUTH_LOGIN_RATE_LIMIT`

**Body**: `{ apiKeyId: string, apiKeySecret: string }`

**Response `200`** (MFA disabled):
```json
{ "accessToken": "eyJ...", "tokenType": "Bearer", "expiresIn": 3600 }
```

**Response `200`** (MFA enabled): a short-lived (5 min), restricted
token that `JwtAuthGuard` rejects everywhere except
`POST /auth/mfa/verify`:
```json
{ "accessToken": "eyJ...", "tokenType": "Bearer", "expiresIn": 300, "mfaRequired": true }
```

- **Errors**: `401` invalid credentials (same message whether the key
  doesn't exist or the secret is wrong — doesn't leak which).

### `POST /auth/revoke`

Revokes the calling token immediately (logout) — same jti-based
mechanism `POST /delegations/:id/revoke` reuses for agent tokens.

- **Roles**: any authenticated caller
- **Response `200`**: `{ revoked: true }`

### `POST /auth/mfa/enroll`

Starts TOTP enrollment — generates a secret (not yet enforced until
confirmed).

- **Roles**: any authenticated caller
- **Response `200`**: `{ secret: string, otpauthUrl: string }` (render
  `otpauthUrl` as a QR code)
- **Errors**: `409` MFA already enabled.

### `POST /auth/mfa/confirm`

Confirms enrollment with a current TOTP code — enables MFA and returns
one-time backup codes.

- **Body**: `{ code: string }` (6-9 chars — TOTP or an unused backup
  code, `XXXX-XXXX` format)
- **Response `200`**: `{ backupCodes: string[] }` — shown once
- **Errors**: `401` invalid code; `409` no enrollment in progress.

### `POST /auth/mfa/disable`

Requires a valid TOTP/backup code — a stolen JWT alone can't turn MFA
off.

- **Body**: `{ code: string }`
- **Response `200`**: `{ disabled: true }`
- **Errors**: `401` invalid code; `409` MFA not enabled.

### `POST /auth/mfa/verify`

Trades a pending MFA token for a full one after proving a valid
TOTP/backup code. The pending token is revoked immediately after use
(defense in depth).

- **Body**: `{ code: string }`
- **Response `200`**: `TokenResponseDto` (a full, normal token)
- **Errors**: `401` invalid code; `409` MFA not enabled.

**MFA isn't optional for an ADMIN-role caller**: `RolesGuard` rejects
every `@Roles(...)`-decorated endpoint with `403
MFA_REQUIRED_FOR_ADMIN` if the calling token carries `ADMIN` and that
merchant's `mfaEnabled` is false — regardless of whether `ADMIN` is the
only role the route allows or one of several. Only the MFA self-service
endpoints above are exempt, since an ADMIN with MFA not yet enabled
still needs a way to enroll. `OPERATOR` and other roles are unaffected.

---

## Merchant Admin (`/admin/merchants`)

Everything below requires `ADMIN`.

### `GET /admin/merchants`

List merchants (secrets never included).

**Called with zero query params**: unchanged legacy behavior — every
merchant, unbounded, newest (`createdAt`) first. Kept exactly as-is on
purpose: 14 existing e2e spec files (24 call sites, counted directly) —
presumably a real admin UI too — rely on getting literally everything
back with no params, and this endpoint predates filtering/pagination
entirely. See
[`../../business-domain/merchants.md`'s "Merchant directory" section](../../business-domain/merchants.md#merchant-directory-list-detail-pagination)
for why defaulting this path to a filtered/paginated page would have
been a real regression rather than a pure extension — and why the unbounded
form is also a genuine scalability/stability liability at this
project's own accumulated merchant count (confirmed rather than theorized —
see `docs/technical/tests/load-testing.md` Finding #9).

**Called with at least one of the params below**: switches to the new
filtered, keyset-paginated path.

| Query param | Notes |
|---|---|
| `merchantId` | Exact match |
| `accountType` | `PLATFORM` or `CONNECTED` |
| `kycStatus` | `NOT_STARTED` / `PENDING_REVIEW` / `VERIFIED` / `REJECTED` |
| `isActive` | Defaults to `true` once any other param here is set — pass `false` to include terminated merchants. Has no effect on the zero-param legacy path above. |
| `afterId` | Keyset cursor — pass the last `merchantId` from the previous page (not the internal `id` — `MerchantSummaryDto` never exposes that) |
| `limit` | Default 50, max 200 |

### `GET /admin/merchants/:merchantId`

Single merchant lookup (secrets never included) — finds a terminated
(`isActive: false`) merchant too, unlike most of the mutation endpoints
below that gate on an active merchant existing to begin with; this is a
pure lookup.

- **Errors**: `404` `MERCHANT_NOT_FOUND`.

### `PATCH /admin/merchants/:merchantId/operational-notes`

Free-form operator notes — account contact, special terms negotiated,
past known issues/escalations. Deliberately unstructured (one text
field, instead of separate "contact"/"terms"/"incident" fields) — see
[`../../business-domain/merchants.md`'s "Merchant directory" section](../../business-domain/merchants.md#merchant-directory-list-detail-pagination).
Replaces the previous value entirely — this is a `PATCH` in the sense
of "update this one field," never an append.

**Body**: `{ notes: string }` (required, max 5000 chars).

**Response `200`**: full merchant summary — `operationalNotes`/
`operationalNotesUpdatedBy`/`operationalNotesUpdatedAt` (`updatedBy` is
derived from the caller's own `merchantId`, never accepted in the body —
same convention as `PATCH .../sanctions-review`). These three fields
also appear on both `GET /admin/merchants` and the detail endpoint
above — same DTO, same ADMIN-only trust boundary as every other field
on it.

- **Errors**: `404` `MERCHANT_NOT_FOUND`.

### `POST /admin/merchants`

Onboards a new merchant — returns the API key secret **once**.

**Body**

| Field | Required | Notes |
|---|---|---|
| `merchantId` | yes | Business-facing id, `[a-zA-Z0-9_-]+`, 3-64 chars |
| `name` | yes | Display name — not treated as a verified legal identity |
| `legalName` / `taxId` | no | If supplied, sanctions/watchlist screening runs against these at full confidence. If omitted, screening falls back to `name` at *degraded* confidence — see [`../../business-domain/merchants.md`](../../business-domain/merchants.md#step-1--identity-capture-and-sanctions-screening-at-creation) |
| `roles` | yes | Subset of `ADMIN`/`MERCHANT`/`OPERATOR`/`READONLY` |
| `platformFeeBps` | no | Default 150 (1.5%) |
| `settlementCurrency` | no | Default: settle in whatever currency was charged |
| `reserveBps` / `reserveHoldDays` | no | Per-charge reserve. Default 0 (none) |
| `accountType` | no | `PLATFORM` (default) or `CONNECTED` (requires `platformMerchantId`) |
| `platformMerchantId` | required iff `accountType: 'CONNECTED'` | |
| `payoutReserveBps` / `payoutReserveHoldDays` | no | Rolling payout reserve, `CONNECTED` merchants only |
| `enabledPspProviders` | no | PSPs this merchant may route charges through — `STRIPE`/`ADYEN`. Default: every PSP this system has an adapter for (currently both) |

**Response `201`**: merchant summary + `apiKeySecret` + `hmacSecret`
(both shown once).

- **Errors**: `409` `merchantId` already exists; `422`
  `SANCTIONS_SCREENING_HIT` — the supplied identity (`legalName`, or
  `name` if `legalName` wasn't supplied) matched a sanctions/watchlist
  list at high confidence. Nothing is created: no merchant row, no API
  key, no HMAC secret. See
  [`../../business-domain/risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening`](../../business-domain/risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening).
  A lower-confidence fuzzy match does **not** error — the merchant is
  created normally with `sanctionsScreeningStatus: 'POTENTIAL_MATCH'`
  for a human to resolve via `PATCH .../sanctions-review` below.

### `POST /admin/merchants/:id/rotate-api-key`

Rotates the API key secret — old one stops working immediately.

**Response `200`**: `{ merchantId, apiKeySecret }` — shown once.

### `POST /admin/merchants/:id/rotate-hmac-secret`

Rotates the HMAC signing key.

**Response `200`**: `{ merchantId, hmacSecret }` — shown once.

### `PATCH /admin/merchants/:id/status`

- **Body**: `{ isActive: boolean }` — deactivating also revokes every
  active session for this merchant.

### `PATCH /admin/merchants/:id/fee-rate`

- **Body**: `{ platformFeeBps: number }` (0-10,000). Takes effect on the
  next charge/capture — never retroactive.

### `PATCH /admin/merchants/:id/fee-tiers`

Sets (or, with an empty array, clears) a volume-based fee schedule that
supersedes `platformFeeBps` once trailing monthly volume crosses a
threshold. See
[`../business-domain-guide.md`](../business-domain-guide.md) and
[`../../business-domain/fee-model.md`](../../business-domain/fee-model.md).

- **Body**: `{ tiers: [{ minVolumeMinorUnits: string, bps: number }] }`
  — strictly ascending, no duplicate thresholds.
- **Errors**: `422` `FEE_TIER_NOT_ASCENDING` (thresholds not strictly
  ascending, or a duplicate) or `FEE_TIER_INVALID_THRESHOLD`
  (`minVolumeMinorUnits` isn't a valid integer string).

### `PATCH /admin/merchants/:id/settlement-currency`

- **Body**: `{ settlementCurrency?: string | null }` — omit/`null` to go
  back to settling in whatever currency was charged.

### `PATCH /admin/merchants/:id/reserve-policy`

- **Body**: `{ reserveBps: number, reserveHoldDays: number }` — setting
  this also flips `riskTierAutoManaged` to `false` (a manual override
  sticks until re-enabled).

### `PATCH /admin/merchants/:id/payout-reserve-policy`

- **Body**: `{ payoutReserveBps: number, payoutReserveHoldDays: number }`
  — the marketplace-payout equivalent of the above; only meaningful for
  a `CONNECTED` merchant.

### `PATCH /admin/merchants/:id/risk-tier-auto`

- **Body**: `{ enabled: boolean }` — re-enables `RiskTieringService`'s
  automatic management after a manual override.

### `POST /admin/merchants/:id/kyc/submit`

Submits (or re-submits) this merchant's KYC application — resolves
**synchronously** against the mock provider (`KYC_PROVIDER=mock`, the
default), returning `kycStatus: 'VERIFIED'`/`'REJECTED'` immediately; a
real provider (`KYC_PROVIDER=persona`) returns `'PENDING_REVIEW'`
instead, with the final decision arriving later via `POST /webhooks/kyc`.
Only meaningful for a `CONNECTED` merchant; gates payout transfers,
never charges.

Also re-runs sanctions/watchlist screening against the submitted
`legalName`, at full confidence — superseding any degraded-confidence
result from onboarding. A high-confidence match rejects the submission
(`kycStatus` is not advanced) rather than leaving the prior status
unchanged.

- **Body**: `{ legalName: string, taxId: string }`
- **Errors**: `422` `SANCTIONS_SCREENING_HIT` — see the same error on
  `POST /admin/merchants` above.

### `POST /admin/merchants/:id/kyb/submit`

Submits (or re-submits) this merchant's KYB (Know Your Business)
application — verifies the *business* (registration, tax ID, beneficial
owners), independently of `kycStatus` (which only verifies an
individual). Same synchronous-mock/async-real provider shape as KYC
(`KYB_PROVIDER=mock`/`persona`), with the final decision on a real
provider arriving via `POST /webhooks/kyb` (a distinct signing secret
from KYC's `POST /webhooks/kyc`). Only meaningful for a `CONNECTED`
merchant. **Not wired into any payout gate** — see
[`../../business-domain/merchants.md#step-3--kyb-for-connected-merchants-only`](../../business-domain/merchants.md#step-3--kyb-for-connected-merchants-only).

Also re-runs sanctions/watchlist screening against the submitted
`legalName`, same posture as KYC submission above.

- **Body**: `{ legalName: string, taxId: string, country: string, beneficialOwners?: [{ name: string, ownershipPercentage: number }] }`
- **Errors**: `422` `SANCTIONS_SCREENING_HIT` — see the same error on
  `POST /admin/merchants` above.

### `PATCH /admin/merchants/:id/psp-entitlement`

Sets which PSPs this merchant's charges may route through — takes
effect on the next charge. Not a global kill switch: narrowing one
merchant's entitlement doesn't affect any other merchant's ability to
use that PSP. See
[`../../business-domain/ledger-and-settlement.md#smart-psp-routing`](../../business-domain/ledger-and-settlement.md#smart-psp-routing).

- **Body**: `{ enabledPspProviders: string[] }` — non-empty, values
  restricted to `STRIPE`/`ADYEN`.
- **Errors**: `422` if `enabledPspProviders` is empty.

A charge (`POST /payments/charge`) whose `preferredProvider` names a
PSP outside this list is rejected with `422
PREFERRED_PROVIDER_NOT_ENTITLED` — not silently routed to a different
PSP. See [`payments.md`](./payments.md#post-paymentscharge).

### `PATCH /admin/merchants/:id/mcc-code`

Sets this merchant's ISO 18245 Merchant Category Code, which derives
`industryRiskCategory` via a static risk lookup table
(`mcc-risk-lookup.ts`) — `RiskTieringService` factors that category
into its tier-escalation logic. An MCC not in the table resolves to
`UNKNOWN`, the same as leaving this unset.

- **Body**: `{ mccCode?: string | null }` — 4 digits, or omit/`null` to
  clear it back to `UNKNOWN`.
- **Errors**: `422` if `mccCode` is set and isn't exactly 4 digits.

### Ambiguous risk observation

`AmbiguousRiskMonitoringService` flags a merchant whose `AMBIGUOUS`
payment incidents (see
[`../../business-domain/payment-lifecycle.md`](../../business-domain/payment-lifecycle.md)'s
note on `AMBIGUOUS`) cross a volume or streak threshold — purely
observational, does not change how that merchant's charges are
processed. See
[`../../business-domain/risk-and-fraud.md`](../../business-domain/risk-and-fraud.md#ambiguous-risk-monitoring-psp-reliability-signal)
for the full design.

#### `PATCH /admin/merchants/:id/ambiguous-risk`

Manually flags or clears a merchant. `reason` is required and, along
with the acting admin/operator's identity, is recorded as a permanent
audit trail (`ambiguousRiskFlagReason`/`ambiguousRiskFlaggedBy`).
Disables `ambiguousRiskAutoManaged` as a side effect — same "manual
input pauses automation" behavior as `PATCH .../risk-tier-auto`.

- **Body**: `{ flagged: boolean, reason: string }`
- **Errors**: `422` if `reason` is missing/empty.

#### `PATCH /admin/merchants/:id/ambiguous-risk-auto`

Re-enables the automated flag/auto-clear logic for this merchant, after
a manual `PATCH .../ambiguous-risk` disabled it.

- **Body**: `{ enabled: boolean }`

#### `POST /admin/merchants/ambiguous-risk/run-auto-clear`

Triggers the daily auto-clear sweep on demand — the same logic the
scheduled job runs, without waiting for it. Only clears merchants with
`ambiguousRiskAutoManaged: true` whose most recent incident is older
than `AMBIGUOUS_RISK_AUTO_CLEAR_DAYS` (default 60).

- **Response `200`**: `{ cleared: number }`

### AML review observation

`AmlReviewMonitoringService` flags a `industryRiskCategory: 'HIGH'`
merchant once it accumulates `AML_REVIEW_HARD_DECLINE_THRESHOLD`
hard-decline events (stolen/lost/fraudulent-card-class outcomes — see
`decline-code-classifier.ts`) within a trailing
`AML_REVIEW_WINDOW_DAYS` window — purely observational, does not change
how that merchant's charges are processed. Unlike ambiguous-risk
observation, this fires a real notification (see
`aml-review-notification-channel` below) the moment the flag trips. See
[`../../business-domain/risk-and-fraud.md`](../../business-domain/risk-and-fraud.md#aml-review-observation-high-industry-hard-decline-signal)
for the full design.

#### `PATCH /admin/merchants/:id/aml-review`

Manually flags or clears a merchant. `reason` is required and, along
with the acting admin/operator's identity, is recorded as a permanent
audit trail (`amlReviewFlagReason`/`amlReviewFlaggedBy`). Disables
`amlReviewAutoManaged` as a side effect — same "manual input pauses
automation" behavior as `PATCH .../ambiguous-risk`.

- **Body**: `{ flagged: boolean, reason: string }`
- **Errors**: `422` if `reason` is missing/empty.

#### `PATCH /admin/merchants/:id/aml-review-auto`

Re-enables the automated flag logic for this merchant, after a manual
`PATCH .../aml-review` disabled it.

- **Body**: `{ enabled: boolean }`

#### `PATCH /admin/merchants/:id/aml-review-notification-channel`

Changes which channel (EMAIL/SLACK/WEBHOOK) and destination this
merchant's `aml_review.flagged` notification goes out on — independent
of `dispute-notification-channel`/`subscription-notification-channel`.
Defaults to `WEBHOOK` with no target configured (no notification sent
until one is set).

- **Body**: `{ channel: 'EMAIL' | 'SLACK' | 'WEBHOOK', target?: string | null }`
- **Errors**: `422` if `channel` isn't one of the three values.

### Sanctions/watchlist screening

Screens a merchant's identity against a real sanctions/watchlist list —
unlike ambiguous-risk and AML review above, a high-confidence match
(`HIT`) is not purely observational: it blocks onboarding and KYC
submission outright (see those sections above). A lower-confidence
match (`POTENTIAL_MATCH`) is observational, same as the other two
signals. See
[`../../business-domain/risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening`](../../business-domain/risk-and-fraud.md#sanctionswatchlist-screening-onboarding--periodic-re-screening)
for the full design.

#### `POST /admin/merchants/:id/sanctions/rescreen`

Re-screens this merchant on demand, against its currently-stored
`legalName`/`taxId` (or `name`, if no `legalName` was ever supplied) —
the same check onboarding/KYC-submit run, without waiting for the
weekly sweep.

- **Response `200`**: merchant summary, with `sanctionsScreeningStatus`
  reflecting the fresh result.

#### `PATCH /admin/merchants/:id/sanctions-review`

Records a human determination on a `POTENTIAL_MATCH` or `HIT` —
clearing a false positive, or confirming/escalating a real one. `reason`
is required and, along with the acting admin/operator's identity, is
recorded as a permanent audit trail. Unlike
`PATCH .../ambiguous-risk`/`PATCH .../aml-review`, this does **not**
disable automatic re-screening going forward — a cleared false positive
today should still be re-screened on the next sweep, since the
determination was about *this specific match*, never a request to
stop checking this merchant at all.

- **Body**: `{ resolution: 'CLEARED' | 'CONFIRMED', reason: string }`
- **Errors**: `422` if `reason` is missing/empty.

#### `PATCH /admin/merchants/:id/sanctions-notification-channel`

Changes which channel (EMAIL/SLACK/WEBHOOK) and destination this
merchant's sanctions-screening notifications go out on — independent of
every other `*-notification-channel` setting. Defaults to `WEBHOOK` with
no target configured (no notification sent until one is set).

- **Body**: `{ channel: 'EMAIL' | 'SLACK' | 'WEBHOOK', target?: string | null }`
- **Errors**: `422` if `channel` isn't one of the three values.

#### `POST /admin/sanctions/run`

Triggers the weekly re-screening sweep on demand — the same logic the
scheduled job runs, without waiting for it. Screens every merchant
whose `sanctionsScreeningStatus` isn't already `HIT`.

- **Response `200`**: `{ screened: number, newHits: number, newPotentialMatches: number }`

All the `PATCH`/`POST` endpoints above (except onboarding/rotation)
return the merchant summary:

**`MerchantSummaryDto` shape**:

```json
{
  "merchantId": "merchant_acme_corp",
  "name": "Acme Corp",
  "apiKeyId": "ak_1a2b3c4d5e6f...",
  "roles": ["MERCHANT"],
  "isActive": true,
  "platformFeeBps": 150,
  "feeTiers": [{ "minVolumeMinorUnits": "1000000", "bps": 100 }],
  "settlementCurrency": null,
  "reserveBps": 0,
  "reserveHoldDays": 0,
  "riskTierAutoManaged": true,
  "mccCode": "5411",
  "industryRiskCategory": "LOW",
  "accountType": "PLATFORM",
  "platformMerchantId": null,
  "payoutReserveBps": 0,
  "payoutReserveHoldDays": 0,
  "kycStatus": "NOT_STARTED",
  "kycApplicationId": null,
  "kybStatus": "NOT_STARTED",
  "kybApplicationId": null,
  "enabledPspProviders": ["STRIPE", "ADYEN"],
  "ambiguousRiskFlagged": false,
  "ambiguousRiskFlaggedAt": null,
  "ambiguousRiskFlagReason": null,
  "ambiguousRiskFlaggedBy": null,
  "ambiguousRiskAutoManaged": true,
  "disputeNotificationChannel": "WEBHOOK",
  "disputeNotificationTarget": null,
  "subscriptionNotificationChannel": "WEBHOOK",
  "subscriptionNotificationTarget": null,
  "amlReviewFlagged": false,
  "amlReviewFlaggedAt": null,
  "amlReviewFlagReason": null,
  "amlReviewFlaggedBy": null,
  "amlReviewAutoManaged": true,
  "amlReviewNotificationChannel": "WEBHOOK",
  "amlReviewNotificationTarget": null,
  "sanctionsScreeningStatus": "CLEAR",
  "sanctionsScreenedAt": "2026-01-01T00:00:00.000Z",
  "sanctionsMatchDetails": null,
  "sanctionsReviewedBy": null,
  "sanctionsReviewedAt": null,
  "sanctionsNotificationChannel": "WEBHOOK",
  "sanctionsNotificationTarget": null,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

Every endpoint in this section: `404` if `merchantId` doesn't exist.

### `POST /admin/merchants/:id/revoke-sessions`

Immediately invalidates every access token currently issued to this
merchant (the merchant-wide JWT revocation list — see
[`system-design.md`](../system-design.md#5-cross-cutting-infrastructure-concerns)).
Note this does **not**, on its own, revoke that merchant's outstanding
agent delegations separately — a delegation JWT carries the merchant's
own `merchantId`/`iat`, so it's covered by this same revocation check
automatically, with no special-casing needed.

**Response `200`**: `{ merchantId, revoked: true }`
