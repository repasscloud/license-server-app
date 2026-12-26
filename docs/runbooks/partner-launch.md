# Starting the partner programme, and stopping it again

The programme is in the code but switched off in production: `PARTNERS_ENABLED` is `"false"` in `wrangler.jsonc`. While it is off nobody can apply, no partner page opens and the store shows no partner code. Direct sales are not affected. The rules and their reasons are in [ADR-0007](../adr/0007-partner-programme.md). Daily work is in the [operations guide](operations.md).

## 1. Before anything goes live

- [ ] The server itself is live and healthy ([go-live checklist](go-live.md)).
- [ ] A lawyer has checked the three agreements (**Admin → Partners → Agreements**). They choose South Australian law, 30 days' notice and limits on liability.
- [ ] A lawyer has checked the return rule against the Australian Consumer Law. Faulty products carry rights that a 7-day limit cannot remove.
- [ ] An accountant has checked the GST on reseller invoices and adjustment notes, GST on commissions, and the credit terms.
- [ ] You have decided each product's rates, inside the agreed ranges: Referral 10–15%, Sales 20–30%, Reseller 25–40%.
- [ ] `PARTNER_PAYMENT_INSTRUCTIONS` holds the bank details for unpaid invoices.
- [ ] The privacy policy mentions the partner link. It stores the partner's code in one cookie for 30 days, only to fill in the order form.

## 2. Migrate

Migrations 0013 to 0024 only add to the database. A test upgrades a copy of an older database and finds every existing customer, licence, invoice and audit row unchanged, and the same licence files afterwards (`tests/integration/partner-upgrade.test.ts`).

- [ ] Back up the database first ([backup guide](backup-and-provider-migration.md)).
- [ ] Run the **Deploy** workflow with migrations. It deploys straight after migrating, which matters: from migration 0013 on, the **previous** version cannot register new store customers. Existing customers and licences keep working.
- [ ] Leave the switch off. Buy, refund and download one licence as usual.

## 3. Rehearse on staging

Staging has the switch on. With Stripe test cards and your own mailboxes:

| Do | Expect |
| --- | --- |
| Publish the agreements. Apply as each kind of partner, approve, accept | An email at each step. No partner page opens before the agreement is accepted |
| Set rates, then terms and a limit for the reseller | Its prices page shows them |
| Invite a customer, accept, order on account | The customer gets the licence and no price. The reseller gets the GST invoice |
| Order by card | Paid in Stripe, delivered once |
| Order above the limit | Refused |
| Return one order | The licence ends. The amount comes off what is owed, or goes back to the card |
| Buy through a referral link, then refund it in Stripe | Commission waits, then disappears |
| Renew a subscription in Stripe (a test clock), before and after the customer moves it to another partner | Each renewal pays the partner that has it then. Earlier commission stays |
| Move a licence to another partner, then return it as the seller | The customer is asked. Nothing changes until it agrees |
| Let a payment page that uses credit expire | The credit is back at once. A payment that still arrives waits under **Payments on hold** |
| End the reseller | Every licence still downloads. The reseller can only see what it owes |
| Install a supplied Custodia licence without a network | It works |

## 4. Switch it on

- [ ] Publish the three agreements in production, set the rates and approve nobody yet.
- [ ] Set `PARTNERS_ENABLED` to `"true"` under `env.production` in `wrangler.jsonc`, through a pull request, and deploy.
- [ ] Start with one reseller you know, with card payments only (0 days) and no limit. Check its first order from start to finish.
- [ ] Add accounts and more partners afterwards. Read **Needs attention** in the admin overview each day in the first month.

## 5. If something is wrong

Use the smallest step that stops the problem:

1. **One partner:** suspend it. Its access and new orders stop at once.
2. **One customer's access:** the customer ends it under **Partners and access**, with no code needed.
3. **The whole programme:** set `PARTNERS_ENABLED` back to `"false"` and deploy. Partner pages, new orders and codes stop. Customers keep every licence. Card payments already made are still delivered, and Stripe refunds still work. Staff can still record payments and decide returns, so nothing owed is lost. Partners cannot see their invoices in the portal meanwhile, so send copies if they ask.
4. **The code:** `npx wrangler rollback --env production` restores the previous version. If that version is from before migration 0013, new store customers cannot be registered on it, so fix forward soon.

Never undo a partner migration by hand, and never restore an old backup to undo a sale: both would lose invoices and licences. Take a mistaken payment back on the partner's page, and revoke a wrong licence on its own page.
