# Per-Charge Fraud-Signal Scoring

[`risk-and-fraud.md`](./risk-and-fraud.md) catalogs the six independent
risk signals this platform tracks; this one gets its own file because
it's architecturally the richest of the six and the one evaluated
per-*transaction* rather than per-*merchant*. All five signals in that
catalog are evaluated **per merchant**, on a rolling window or at
onboarding. This one is evaluated **per charge**, before the PSP is
ever called — `FraudSignalResolverService.resolve()` resolves it,
`PaymentAggregate.calculateRiskScore()`'s `fraudSignals` parameter folds
the result in.

**Two independent inputs, combined additively** by the pure domain
function `evaluateFraudSignals()`:

1. **Velocity** — how many times a key has been seen in the last 5
   minutes / 1 hour / 24 hours, via `CachePort.incrWithWindow()` (the
   same atomic fixed-window-counter shape `RedisThrottlerStorage` uses
   for rate limiting — a different concern, same atomicity requirement).
   Three dimensions, each a *separate* counter:
   - **Device** (keyed on the checkout page's opaque
     `deviceFingerprintId`) and **IP** (hashed) — **deliberately not
     merchant-scoped**. The point of these two is cross-merchant
     correlation: the same device/IP hitting merchant A then merchant B
     in a short window is exactly the card-testing/fraud-ring pattern a
     per-merchant signal can't see. The only thing ever exposed to a
     caller is the count itself — there is no code path that lets one
     merchant's charge resolve *which* other merchant contributed to
     that count, by construction (`incrWithWindow()` returns a number,
     nothing else).
   - **Merchant** (keyed on `merchantId`) — deliberately *is*
     merchant-scoped. A different question from the two above: "is this
     one merchant being hit unusually hard right now," not cross-merchant
     correlation.
   - Short windows are weighted higher than long ones for the same
     reason a burst in 5 minutes is a card-testing signature and the same
     count spread over 24 hours usually isn't. IP is weighted lower than
     device at every window — a shared NAT/corporate IP can legitimately
     produce many unrelated charges; a device fingerprint can't.
2. **Device-consistency signal** — `DeviceFingerprintPort.resolve()`,
   selected via `DEVICE_FINGERPRINT_PROVIDER` (`mock` / `self-hosted`).
   **Deliberately not a commercial vendor integration**: the underlying
   checks (`navigator.webdriver`, a `HeadlessChrome` user agent, zero
   `hardwareConcurrency`, empty plugins+languages together) are public,
   long-published automation tells that this platform doesn't need to
   license. The honest trade-off accepted here: public techniques are
   also publicly evadable; what a commercial vendor actually sells
   beyond the same underlying signals is continuous upkeep against new
   evasion, which this adapter doesn't attempt. The plan if this ever
   needs to change is a self-hosted-version-first, commercial-grade-
   second path: launch on this self-maintained implementation, and
   switch to a commercial vendor adapter only once real production data
   (a measured false-negative/miss rate) justifies the ongoing cost —
   an operator can also force that switch manually at any time rather
   than waiting on the automatic threshold. `DeviceFingerprintPort`'s
   abstraction exists specifically so that switch is an adapter swap
   rather than a redesign — though the port's output contract has to stay rich
   enough (score + flags + metadata) to absorb whatever a future vendor
   adapter returns, and switching does reset per-device history (the
   new adapter computes fingerprint IDs differently), both worth
   deciding deliberately rather than discovering at cutover time.

**Why this is blended into `riskScore`, unlike `pspRiskSignal`.**
`pspRiskSignal` (Stripe Radar's outcome / Adyen's fraudResult) is kept
deliberately *separate* from `riskScore` because it doesn't exist until
*after* the PSP responds — folding it in retroactively would silently
change a value several callers already treat as final (see
`PaymentAggregate`'s own docblock on `markSucceeded()`). Velocity and
device-consistency signals don't have that problem: a device
fingerprint ID arrives with the charge request itself, and velocity is
this platform's own data — both are available *before* the PSP is ever
called, the same timing `agentContext`'s two signals already have. So
unlike `pspRiskSignal`, the score contribution genuinely is blended in.
What's still recorded independently is *which specific rules fired*
(`PaymentEntity.fraudSignalFlags`, e.g. `DEVICE_VELOCITY_FIVEMIN_HIGH`,
`HEADLESS_BROWSER_SUSPECTED`) — so an auditor isn't left with only the
blended number, the same "don't lose the ability to ask *why*" posture
`pspRiskSignal` itself exists for, just applied differently given the
different timing constraint.

**Known gap, still open**: a "same card" velocity dimension is
conspicuously absent above. Checked before writing this: nothing in
`src/` captures a stable per-card identifier today — `BinInfo` only
carries the 6-8 digit BIN range, shared by every card a given issuing
bank/product tier has issued, far too coarse for "has this *specific*
card been seen before." Stripe's `card.fingerprint`/Adyen's equivalent
field would supply one, but neither PSP adapter currently stores it.
Closing this means a PSP-adapter change rather than a `FraudSignalResolverService`
change — tracked as an open item in the roadmap doc above rather than
dropped silently.

**Rule-based, calibrated against synthetic data — not yet against real
traffic.** See
[`threshold-calibration.md`](../technical/tests/threshold-calibration.md#fraud-signal-scoring-calibration-a-third-independent-generator)
for the full methodology and numbers; summary here: a synthetic
population including the exact failure mode that caused a real e2e
regression (many distinct legitimate devices sharing one IP) found
that the originally-assumed-safe score threshold of 30 still misflags
5.4% of that scenario, and only a threshold of 40 drove it to 0% on
that population — a real, measured finding rather than a plausibility
argument. It also found a structural limitation independent of any
threshold: a deliberately slow/low-volume ("stealthy") card-testing
pattern evades velocity-based detection entirely, capping recall around
67-68% — a known limitation of this signal type that no threshold
tuning fixes. All thresholds are env-configurable
(`FRAUD_DEVICE_VELOCITY_*`/`FRAUD_IP_VELOCITY_*`/
`FRAUD_MERCHANT_VELOCITY_*`), same idiom as `RISK_TIER_HIGH_THRESHOLD`.
What's still open: real traffic to calibrate against instead of a
synthetic stand-in — the calibration script is structured so swapping
it in is a simple data change once it exists, rather than a rewrite.
