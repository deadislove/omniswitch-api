<!--
INTERNAL NOTE — DELETE THIS COMMENT BLOCK BEFORE SENDING EXTERNALLY.

This memo is drafted to be sent to outside counsel / local advisors. It
intentionally contains no internal code references, file paths, or
engineering jargon — only the business facts and legal questions
counsel needs.

Before sending, the business/product team must confirm or correct
Section 3 ("Our Current Operating Model") — it is drafted from the
payment architecture (Stripe Connect / Adyen for Platforms sub-merchant
relationships) as engineering understands it, and has not been verified against
actual merchant agreements or real checkout/receipt/support experience.
If any of those six facts are wrong, counsel's analysis could be wrong
too — check this section carefully first.

Everything in Section 4 ("What We Believe We Know So Far") is
preliminary research from public sources rather than legal advice, and is
explicitly flagged as such in the memo itself — no changes needed there
unless the business wants to add/remove a jurisdiction.
-->

# Memo: Card Surcharging and Marketplace Facilitator Status — Request for Legal Review

**To**: [Outside Counsel / Local Advisor Name]
**From**: [Company Name]
**Re**: Legal review needed before enabling card surcharging and confirming marketplace facilitator tax exposure in the United States, Canada, Singapore, and Australia
**Date**: [Date of sending]

---

## 1. Purpose of This Memo

We are preparing to launch two related features before going to
production, and need your confirmation on open legal questions in each
area before we proceed:

1. **Card surcharging** — allowing merchants on our platform to pass a
   card-acceptance fee through to their own customers.
2. **Marketplace facilitator sales-tax status** — confirming whether
   our company could be treated as a "marketplace facilitator" under
   state/provincial sales-tax law in any of our target markets, despite
   not applying for that status.

We have done preliminary research from public sources on both topics
(summarized in Section 4) to narrow the questions and save you time,
but none of it should be relied upon as a final answer — that is what
we are asking you to confirm.

**Target markets**: United States, Canada, Singapore, Australia.

---

## 2. Our Business Model, in Brief

We operate a payment orchestration platform: merchants use our
platform to accept card payments from their own customers. We route
each transaction to one of several underlying payment processors
(currently Stripe and Adyen) based on cost, availability, and the
transaction's characteristics. We do not ourselves hold a card-network
acquiring license or payment facilitator registration — the underlying
card-acceptance relationship is held by Stripe and Adyen themselves,
and our merchants operate as sub-accounts under those processors'
existing arrangements.

---

## 3. Our Current Operating Model (please confirm this is accurate before relying on our analysis)

For the marketplace-facilitator question specifically, the following
facts about how our platform actually operates matter a great deal to
the legal analysis. **This section reflects our current understanding
and should be verified internally before you rely on it:**

1. **At checkout**, the end consumer sees the merchant's own name and
   branding as the party they are paying — not our company's name.
2. **Receipts/invoices** issued to the end consumer are issued in the
   merchant's name rather than ours.
3. **Refunds and disputes** are processed under the merchant's own
   identity with the card networks and the consumer, even though our
   platform's systems may execute the underlying technical steps.
4. **Funds flow** directly from the card network to the merchant's
   payout, through Stripe's or Adyen's own settlement rails — our
   company does not, at any point, hold legal title to the funds.
5. **Pricing/discounts/product content** are set entirely by the
   merchant; our platform does not control or influence the final sale
   price or what is being sold.
6. **End consumers** are located across [fill in: the markets where
   your merchants' customers are actually located — this determines
   which states'/provinces' rules are even potentially in scope].

If any of these six facts is actually different in practice (for
example, if our branding appears anywhere in the consumer-facing
checkout or receipt flow, or if we ever take title to funds even
briefly), please let us know before finalizing your analysis, since
several jurisdictions' rules turn specifically on these facts.

---

## 4. What We Believe We Know So Far (preliminary research rather than legal advice — please confirm or correct)

### 4.1 Card Surcharging

**United States**
- Disclosure: Visa and Mastercard both require disclosure to the
  consumer at the point of sale and on the receipt (surcharge shown as
  a separate line item), under their own card network operating rules
  rather than a federal statute.
- Cap: both networks cap the surcharge at the lower of (a) the
  merchant's own actual average card-acceptance cost, or (b) a flat
  ceiling — 3% for Visa (since April 2023), 4% for Mastercard. Neither
  network's cap varies based on whether the card was issued
  domestically or internationally.
- Banned states: our research found Connecticut, Massachusetts, and
  Maine currently prohibit surcharging. Several other states
  (California, Texas, Florida, Kansas) have surcharge-ban statutes on
  the books that have reportedly been struck down by federal courts on
  First Amendment grounds and are described as unenforceable — we
  would appreciate your confirmation of current enforceability state by
  state. Louisiana reportedly bans *debit* card surcharging specifically
  as of August 1, 2026.
- Network registration: Visa requires 30 days' advance written notice
  to Visa and to the merchant's acquiring bank before surcharging
  begins. Mastercard's registration requirement in the US appears to be
  in flux (described in our sources as "not presently required" while
  Mastercard revises its rules, though we could not confirm this
  directly against Mastercard's own current rule text).
- **Open question for you**: in a multi-merchant payment-facilitator
  arrangement like ours, does the registration/notice obligation fall
  on us (as the entity managing the relationship with Stripe/Adyen), or
  does each individual merchant need to register separately? We could
  not find a source addressing this directly.

**Canada**
- Credit card surcharging has been legal since October 2022 under the
  Code of Conduct for the Payment Card Industry in Canada. Surcharges
  are capped at the lower of the merchant's actual acceptance cost or
  2.4%.
- Debit cards (Interac, Visa Debit, Debit Mastercard) cannot be
  surcharged at all.
- Quebec has a separate provincial rule: Quebec consumers cannot be
  surcharged on either credit or debit transactions.
- Advance notice to the card network and the merchant's acquirer is
  required before surcharging begins, similar to the US requirement.

**Singapore**
- We did not find a Singapore statute that bans surcharging outright.
  However, our research indicates Visa's own global rules prohibit
  surcharging by default unless local law expressly permits it, and
  Singapore has no such law — meaning surcharging may not be
  practically available to our merchants there regardless of local
  statute. We would appreciate your confirmation of this reading of
  Visa's rules as they apply in Singapore specifically.

**Australia**
- 🔴 **Time-sensitive**: our research found indications that a
  scheme-level surcharge restriction may have taken effect around
  October 1, 2026 (via the Reserve Bank of Australia stepping back and
  allowing card networks to impose their own no-surcharge rules), but
  the primary regulatory source we reviewed used conditional language
  rather than confirming a firm effective date, and multiple industry
  sources describing the change were inconsistent with each other on
  timing. **Given today's date, we need your help confirming the
  current, actual status of surcharging in Australia as a priority
  item** — ideally by checking directly with a major Australian
  acquiring bank's current merchant guidance, beyond just the regulatory
  consultation papers.

### 4.2 Marketplace Facilitator Sales-Tax Status

Most US states use some version of a two-part test: a company is a
"marketplace facilitator" if it (1) facilitates the sale — operates a
marketplace, lists products, or otherwise connects buyer and seller —
**and** (2) collects payment from the buyer, directly or indirectly,
and remits it to the seller.

States differ meaningfully on whether a company whose only role is
payment processing is carved out of this test:

- **Virginia** has an explicit statutory exemption for a payment
  processor whose sole activity is handling the transaction between
  two parties.
- **Washington** uses a three-part test (contracts with sellers,
  operates the marketplace, and does at least one of: listing, pricing,
  branding sales as its own, or handling customer service/returns) —
  all three must be met.
- **California does not have a payment-processor exemption** — payment
  processing itself is listed as one of the activities that can satisfy
  part of California's test. A company that might be safely outside the
  definition in Virginia or Washington is not automatically safe in
  California.
- We did not find any court decision or revenue department ruling
  directly addressing whether a payment orchestration company that
  never holds legal title to funds (because the underlying processors
  hold their own facilitator relationships with the card networks)
  counts as "collecting payment" for this purpose. This is the central
  open question, and it is exactly what we are asking you to assess
  using the operating facts in Section 3 above.

**What we need from you**: an assessment of our marketplace-facilitator
exposure in each state/province where our merchants' end consumers are
located, based on the six operating facts in Section 3. If the
assessment indicates exposure in any jurisdiction, we would also
appreciate your recommendation on next steps (e.g., restricting
merchant access in that jurisdiction, restructuring the arrangement, or
accepting the obligation and building a remittance process).

---

## 5. What We Are Asking You To Deliver

1. Confirmation (or correction) of each item in Section 4, with your
   own sourcing and the date you verified it.
2. An assessment of marketplace-facilitator exposure per
   state/province, based on Section 3's operating facts.
3. Given the Australia item above is time-sensitive, we would
   appreciate that one being prioritized if possible.
4. Please flag anywhere your answer could change if the facts in
   Section 3 turn out to be different from what we've described — we
   will re-verify those with our product team before relying on your
   analysis.

We are happy to set up a call to walk through our platform's actual
operating flow in more detail if that would help your assessment.
