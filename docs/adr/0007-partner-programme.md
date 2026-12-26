# ADR-0007: Partner programme and organisations

- **Status:** Accepted, switched off in production (`PARTNERS_ENABLED`)
- **Date:** 2026-12-26
- **Issues:** #113 to #120

## Context

Referral partners, sales partners and resellers will sell alongside the store. One customer may buy directly and from several
partners at once. A partner must never see another partner's customers, licences or prices, and losing a partner must never
cost a customer a licence.

## Decision

1. **`customers` stays the legal licensee.** Its ID is the wire `customerId`, so licence files, vectors and clients do not change.
   A partner is an organisation in `customers` with a row in `partners`; it can also hold licences itself.
2. **These are separate facts, never one "account owner" field:**

   | Question | Where |
   | --- | --- |
   | Who holds the licence? | `entitlements.customer_id` |
   | Who paid us? | `purchases.customer_id` |
   | Who supplied it? | `entitlements.supplied_by`: permanent, NULL means RePass Cloud |
   | Which region uses it? | `entitlements.unit_id`: the customer decides |
   | Which partners does a customer work with? | `partner_relationships` |
   | Who may act for an organisation? | `customer_members`, checked in `src/services/access.ts` |

3. **An email address identifies a person, not an organisation.** A person may run several. The store keeps using the address's
   default customer (`customers.store_default`), which every existing customer is.
4. **An invitation gives no authority.** Its link works once, for 14 days, only for the invited address, and only for an
   organisation that person manages or creates while accepting. The partner is never told whether the address was known.
5. **Services check access themselves**, not only the page. Anything not allowed is reported as not found.
   A partner reaches the licences it supplied, at the level the customer leaves it (`supplied_access`), plus what the customer
   approved in `access_grants` for chosen licences, a region or the whole organisation. The view `partner_licence_access` is the
   only definition of that reach, so lists and checks cannot disagree. Levels: `view`; `support` adds files and device releases;
   `manage` adds activation keys. No level gives invoices, prices or people.
   Working for a partner needs an authenticator code, and approving or widening access needs one from the last 15 minutes.
   Taking access away never does.
6. **The workspace is in the address**, `/portal/partner/<id>`, and is checked on every request. No "current workspace" is stored, so
   two tabs cannot mix up customers. Partners never see another supplier's name. Customers never see partner prices.
   An emailed invitation link is not carried through sign-in: `/portal/invitations` lists what was sent to the verified address.
7. **Production keeps the programme off** until the owner sets `PARTNERS_ENABLED` to `"true"`. The tables are inert without it.
8. **What a reseller owes is worked out, never stored.** Each invoiced order has a total, and `partner_entries` is an append-only list of
   payments, corrections and cancellations against it. The view `partner_order_balances` adds them up. Orders on account lock the partner's row first,
   so two orders at once cannot pass the credit limit.
9. **Who supplied a licence is history; who looks after it can change.** `entitlements.supplied_by` never changes. `support_by` and
   `renewal_by` start with the supplier (`renewal_by` also with a referring partner) and move by customer decisions, together or apart, each recorded in `licence_handovers`. A
   partner reaches the licences it supports now, plus any the customer granted. Ending a relationship hands both duties to
   RePass Cloud and revokes grants, but never touches a licence, an order or what is owed.
10. **Commission is read from the payment, never stored as a balance.** A code on the order freezes the partner and its rate in the
   checkout. When the order is paid, `partner_commissions` records it once. The view `partner_commission_values` works out what it
   is worth now, so a refund or dispute counts however late it comes. `commission_payments` is an append-only list of what staff paid.
   Each renewal is a sale of its own (`partner_commissions.renewal`), for the partner in `entitlements.renewal_by` when it is paid, at
   that partner's rate on that day. An automatic renewal is tied to its Stripe invoice. Buying the same product again without a code
   within 90 days of the licence's end counts as a renewal; with a code, the code decides. Moving a licence never moves what was
   already earned. Resellers earn their margin on their own orders, so a customer's direct renewal pays them no commission.

11. **Account credit is reserved, then used or released, never both.** Placing an order reserves credit. Delivering it uses the credit.
   Cancelling it, or its payment page closing, releases the credit for good: the database refuses to undo a release, or to deliver
   the order until the same amount arrives in another way. A card payment that arrives after a release is held, even when there is
   enough credit. Staff refund it, or collect the missing amount and record it. Each step is in `audit_events` as
   `partner.credit_reserved`, `credit_released`, `credit_consumed`, `held_payment`, `held_collected` or `held_refunded`.

12. **Money belongs to whoever made the sale; the licence is managed by the customer's current partner.** The seller can ask to return a
   licence for its current term even after the customer moved it or left. Then `partner_returns` waits in status `customer`: a manager
   of the customer must agree, with an authenticator code, within 14 days. The usual rules follow: at once if the seller asked within 7
   days, otherwise staff decide. Declined or unanswered, nothing changes. The current partner is told each time, without the seller's
   name or any price. The refund or credit goes to the seller. A later term is another sale, so the seller cannot return it.

## Consequences

- Existing licences need no backfill: no supplier means direct, which is true of all of them.
- Only the default customer may take over a Stripe customer found by email. A person's other organisations get their own.
- After migration 0013, the previous Worker version cannot create **new** store customers, because the unique index on email is
  now partial. Existing customers and licences keep working. Deploy straight after migrating, as the go-live checklist does.
