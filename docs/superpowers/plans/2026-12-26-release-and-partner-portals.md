# Finish the release, then build the reseller portals

This replaces the earlier clean-up plan of the same date (commit `4751060`) and adds the new tickets, #113 to #120. I rechecked the old plan today and it still holds. Custodia's `dev` has moved, but not its licensing code.

**By 8pm:** everything below merged to `dev`, with the reseller features switched off in production. At the pace of 24 December (8 PRs in about 2 hours), these 16 PRs should take me 4 to 5½ hours, so the evening is tight. If time runs short, commissions (15) move to another day first, but the acceptance tests (16) still run on whatever is merged. I report by 7:45pm.

## Rules for every PR
- Branch from `dev`, write tests first, open a PR into `dev`, then ask for `@codex review`. Merge only when Codex and CI both pass on the latest commit, then delete the branch. A GitGuardian failure over the demo secrets doesn't block a merge; I'll list any for you.
- No production deploys, live payments or production secrets, and no direct changes to `main`.

## Part A: clean up and release (#98 to #104)
- **Clean up:** delete the 8 local and 15 remote old branches. Resolve the 12 answered Codex threads after checking each fix. Add evidence to #99 to #103.
- **Local staging in Docker:** clear out this Mac's existing Docker containers, networks, volumes, images and build cache, as you allowed. Then run a staging PostgreSQL in a container, with the migrations, the least-privilege database role and demo products.
- **Demo secrets:** generate new ones for this setup only, in the git-ignored `.dev.vars` (backing up any existing file first). Nothing is reused from production or the old `.env` files.
- **Staging checks:** run the go-live staging list against it. Real Stripe test payments need `stripe login` to be working; otherwise I use the stand-in and say which checks that covers.
1. **Tidy:** save this plan in the repo, add the PR rules to `CLAUDE.md`, archive `OVERNIGHT-REPORT.md`, and remove `products.csv.bak` if it holds nothing unique.
2. **Store names:** fix the two unanswered #95 findings: generic edition names, and offers that look identical in the selector.
3. **Custodia handoff:** rerun the rehearsal against its current `dev`, then write `docs/integrations/custodia-handoff.md`.
   - **Production key guide:** add `docs/runbooks/custodia-production-key.md`, linked from the go-live and Custodia launch guides. It covers where to create the key (the production admin under **Signing keys**, or the API), what must be in place first, backing up the secret that encrypts it, adding the public half to Custodia, and checking one licence.
   - **Custodia prices:** fill in the 10 blank currencies in `docs/catalogue/custodia.csv` from the AUD prices. I found no saved formula in this repo, so I'll use the ratios behind your CurseDelete Enterprise prices (A$299 is US$199), rounded to the nearest price ending in 9. For example, A$999 becomes US$669 and A$2,499 becomes US$1,659. The PR lists every price, and nothing goes on sale.
4. **Custodia check in CI:** run its real verifier on every PR. An earlier session wasn't allowed to edit the CI workflow; if that happens again, I'll skip this and tell you.
5. **Release 1.0.0-rc.2:** changelog, status and version, on a release branch cut before any reseller code. I open the PR to `main`; you merge it. I add the local staging results to #98 and #104, which stay open for the checks that need a deployed copy.

## Part B: reseller portals (#113)
6. **Organisations (#114):** `customers` stays the legal licensee, so licence files and IDs don't change. Migration 0013 adds regions, reseller relationships, expiring invitations and a permanent record of who supplied each licence. Existing licences are recorded as direct. Includes ADR-0007 and the off switch.
7. **Access (#115):** one permission check in a new `src/services/access.ts`, used by every portal route and service. Adds customer-approved grants by licence, region or whole organisation, with expiry and instant revocation. Adds authenticator codes, which the customer portal lacks today. Also blocks direct links to a disabled customer's licences, which the current checks appear to allow.
8. **Workspaces (#116):** a switcher between customer and reseller views. Customers see licences grouped by supplier, never wholesale prices.
9. **Sign-up and agreements (#117):** people apply as a Referral Partner, Authorised Sales Partner or Authorised Reseller, and you approve them. I draft a template agreement for each. Partners must accept theirs in the portal before doing anything else, and again at their next sign-in or page load after you publish an update. Each acceptance records the version, person and time.
10. **Partner rates (#117):** set per product, and refused outside these ranges: Referral 10–15% commission, Sales Partner 20–30% commission, Reseller 25–40% off. Applicants see no partner prices. Suspended partners can't place new orders.
11. **Prepaid reseller orders (#118):** the reseller pays through Stripe and the client is the named licensee. The reseller, and only the reseller, gets the GST invoice.
12. **Payment terms (#118):** you set each reseller to pay now (net 0), or net 14, net 30 or a custom number of days. An **account** lets them order up to a credit limit you set, and needs terms longer than 0 days. Locking stops simultaneous orders from exceeding the limit. Amounts owed, due dates and payments are kept in PostgreSQL.
13. **Partner refunds (new):** partners log these themselves. Within 7 days of the order they get a full refund, or the amount comes off what they owe. After that they get account credit, minus processing costs, for future orders. Either way the licence is revoked, and the partner confirms any offline file was removed, because we can't switch those off remotely.
14. **Leaving and transfers (#119):** ending a reseller stops its access and new orders, but its customers' licences keep working. Moving support and moving future renewals are separate customer approvals.
15. **Commissions (new):** a referral link or code ties a direct sale to its partner. Commission counts after the 7-day refund period and is reversed if the sale is refunded. The portal shows what is owed, and you pay it yourself and record the payment.
16. **Acceptance tests (#120):** the Health scenario from start to finish, all three partner types, cross-tenant attempts on every route, a migration test on existing data, and rollout and rollback guides.

## Choices I've made: comment on any you'd change
- **Who invoices the client:** for Referral and Sales Partners, RePass Cloud sells to the client and pays the partner commission. Resellers buy from you and invoice the client themselves.
- **Commissions are now in scope.** #113 and #117 leave them out, so I'll note your change on those tickets.
- **The 7-day rule covers partner orders only.** Direct customers keep today's refund process.
- **Processing costs** are the Stripe fee recorded for that order, or zero if it wasn't paid by card.
- **Late refunds have no cut-off in your note**, so any request after 7 days waits for your approval before the credit is added.
- **The customer must accept an invitation before a reseller can order for them.** This is safer, but the first sale waits on the customer.
- **A matching email never links anything.** The invited person chooses an existing organisation they manage, or creates a new one. One email can then run several organisations; the database currently allows only one.
- **Authenticator codes** are required for resellers and for approving access, and optional for other customers.
- **Your staff keep the separate `/admin` sign-in**, so #116's single sign-in covers customers and resellers only.
- **Resellers sell perpetual and fixed-term licences first.** Auto-renewing subscriptions stay direct for now.
- **Left out for now:** deal registration, territories, a support ticket system, automatic commission payouts and white-label quotes. Support cases go by email to the right party. Demo (NFR) licences use your existing free grant, labelled as NFR.

## Still needs you (doesn't block today's work)
- **Before 1.0.0:** a staging copy on Cloudflare, with a database it can reach. The Docker one covers local testing, but not the deployed site, its Stripe webhook address or real email delivery.
- **Before selling Custodia:** a quick check of the calculated prices, and creating the production signing key with the new guide when you move to production.
- **Before any live partner sale:** your rate for each product and each account's credit limit. Your lawyer and accountant also need to check the three template agreements, GST on invoices and commissions, the credit terms, and the refund rule. Australian Consumer Law gives refund rights for faulty products that a 7-day limit can't remove.
