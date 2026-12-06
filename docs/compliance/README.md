# Compliance

This folder covers compliance areas that are about *how long data is
kept and what happens to it over time* — distinct from
[`../technical/security-and-compliance.md`](../technical/security-and-compliance.md),
which covers JWT revocation design and PCI DSS scope/gaps (protecting
data while it's live, rather than what happens to it as it ages), and from
[`../business-domain/compliance-and-security.md`](../business-domain/compliance-and-security.md),
which explains *why* these requirements shaped specific domain-model
decisions rather than documenting the mechanisms themselves.

## What's here

- [`external-counsel-memo-surcharging-and-marketplace-facilitator.md`](./external-counsel-memo-surcharging-and-marketplace-facilitator.md) —
  a ready-to-send briefing for outside counsel / local advisors on two
  open legal questions before enabling card surcharging in the US,
  Canada, Singapore, and Australia: surcharge compliance per market,
  and whether this platform could be functionally classified as a
  "marketplace facilitator" for sales-tax purposes despite not applying
  for that status. Contains preliminary public-source research (not
  legal advice) to narrow the questions, and a section of operating
  facts that **must be verified by the product team before sending** —
  see the file's own leading comment.
- [`data-retention.md`](./data-retention.md) — this project's AML
  (anti-money-laundering) record-keeping approach: what gets kept, for
  how long, what "archived" vs "deleted" actually means here, how the
  scheduled jobs that enforce this work, and — most importantly for
  anyone deploying this somewhere real — **how to configure the
  retention periods for a specific jurisdiction**, since this is a POC
  meant to be adaptable rather than a one-size-fits-all compliance product. Its
  ["Jurisdictional compliance review checklist"](./data-retention.md#jurisdictional-compliance-review-checklist)
  section is the concrete starting point for that review — a checklist
  of what to confirm, rather than a set of answers already filled in.

## No third-party certification exists

Stated plainly, since it's easy to miss buried in caveats elsewhere:
**this project holds no third-party compliance certification of any
kind** — no SOC 2 (Type I or Type II), no PCI DSS Level 1 (a QSA-assessed
report), no ISO 27001. [`../technical/compliance-certification-roadmap.md`](../technical/compliance-certification-roadmap.md)
maps what real technical evidence already exists and prices/sequences a
real path toward SOC 2 and PCI DSS — but a roadmap and a self-assessment
are not a certification. Getting an actual one requires a real
third-party auditor, a real observation period, and a real budget, none
of which this repository can produce as code.

## The honest scope of this folder

This project is a reference implementation rather than a certified
compliance system. AML record-keeping requirements are set by each jurisdiction's
own regulator (differ by country, and sometimes by transaction type
within a country) — nothing in this repo has been reviewed by legal or
compliance counsel for any specific jurisdiction. `data-retention.md`
documents a real, working mechanism with sensible, commonly-seen
defaults (180-day hot-to-cold archive threshold, 8-year deletion
threshold) — but those specific numbers, and whether "export to a local
JSON file then delete" is an acceptable deletion mechanism at all, are
exactly the kind of thing a real deployment needs its own compliance
review to confirm before relying on this in production. See
`data-retention.md`'s own "What this doesn't cover" section for the
specific gaps.
