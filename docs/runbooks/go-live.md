# Go-live checklist

The order matters. Commands are for zsh on a Mac, with the Keychain names from [deployment.md](deployment.md). Nothing here has been run against production.

Production already runs the October release (database version 0008). This release adds migrations 0009 to 0012. On a copy of that version's database they kept every licence unchanged.

## 1. Staging

To rehearse on your own Mac first, run `scripts/local-staging.sh run` (needs Docker and `psql`). It covers everything except the deployed site, its webhook address and real email delivery.

- [ ] Create a separate PostgreSQL database for staging, then a Hyperdrive configuration for it ([deployment.md, section 2](deployment.md#2-cloudflare)) named `repass-license-staging`, with `--caching-disabled`.
- [ ] Put its ID in `wrangler.jsonc` in place of `REPLACE_WITH_STAGING_HYPERDRIVE_ID`.
- [ ] Set the staging secrets, all different from production, with Stripe **test** keys.
- [ ] Create the GitHub environments `staging` and `production`, with a required reviewer on `production`.
- [ ] Run the **Deploy** workflow for staging with migrations.
- [ ] In Stripe test mode, add the staging webhook endpoint ([deployment.md, section 5.1](deployment.md#51-test-mode)).
- [ ] On staging, with Stripe's test cards, check each of these and keep the order references:

| Do | Expect |
| --- | --- |
| Buy with `4242 4242 4242 4242` | Email with licence and invoice; the order shows three steps done |
| Start an order and press Back in Stripe | "You left checkout", nothing charged, the same selection offered again |
| Pay with `4000 0000 0000 0002`, then `4242…` | Declined in Stripe, then one licence |
| Resend `checkout.session.completed` from Stripe | Still one licence and one email |
| Disable the webhook endpoint, buy, wait 15 minutes | Delivered by the regular check, with a "Stripe is not telling this server" alert |
| Use a sign-in link twice, or after it expires | A clear message and a link to get a new one |
| Refund in full in Stripe | Refund email with an adjustment note; the licence is revoked |

## 2. Before touching production

- [ ] Merge `dev` into `main` with CI green.
- [ ] Check which mode the current production Stripe key is in: `sk_test_…`/`rk_test_…` or `…_live_…`. This release refuses a key that doesn't match `STRIPE_MODE`, which is `test` in `wrangler.jsonc`. With a live key, checkout stays closed until step 4.
- [ ] Back up the database and test the backup ([backup guide](backup-and-provider-migration.md)). Check that the key encryption secret is stored offline.
- [ ] Set `OPERATOR_ALERT_EMAIL` to a mailbox that someone reads every day.

## 3. Deploy

- [ ] Run the **Deploy** workflow for production with migrations. It migrates, then deploys straight after. In the minute between, taxed checkouts fail with an error (nobody is charged); licences and devices keep working.
- [ ] Run a read-only check:

```zsh
H=https://license-server.repasscloud.com
curl -s $H/readyz                                    # "configurationComplete":true
for p in / /store /portal/login /admin/login /robots.txt /sitemap.xml /assets/social.png; do curl -s -o /dev/null -w "%{http_code} $p\n" $H$p; done
```

- [ ] In the admin overview, fix anything listed under **Needs attention**.
- [ ] Hide or finish every product you aren't ready to sell (**Products**, set to private). Anything public with an active offer is on sale.
- [ ] Activate a real CurseDelete licence on one device.

If the new version misbehaves, `npx wrangler rollback --env production` restores the old one without touching the database. Taxed purchases don't work on the old version after these migrations, so fix forward soon.

## 4. Take real payments

Follow [deployment.md, section 5.2](deployment.md#52-taking-real-payments): activate the Stripe account, make a **live** restricted key and webhook endpoint, and set `STRIPE_MODE` to `live`. Then:

- [ ] Buy the cheapest licence with your own card. Check the bank statement name, email, tax invoice, portal download and order page.
- [ ] Refund it. Check the refund email and that no alert was raised.
- [ ] Ask an adviser to confirm the GST setup, invoice wording, refund policy and terms. Prices carry 10% GST in AUD and no tax in other currencies.

## 5. Custodia

- [ ] Create [Custodia's production signing key](custodia-production-key.md).
- [ ] Follow [custodia-launch.md](custodia-launch.md).

## 6. Advertise

- [ ] Send adverts to `/store/products/<name>`. Campaign tags such as `?utm_source=` are fine.
- [ ] Only link products that passed a real purchase above.
- [ ] For the first week, read the admin overview each morning and evening.
