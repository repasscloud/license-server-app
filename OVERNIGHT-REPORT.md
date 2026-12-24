# Overnight report: 24 December 2026

The platform is built, tested and merged into `dev`, but **it is not selling yet**. What remains needs your accounts or your decisions, listed below. I did not touch `main`, production, live payments or production secrets.

## What needs you

1. **Staging.** There is no staging database, so nothing has run on a deployed copy of this release. The webhook endpoint and real email delivery are therefore untested.
2. **Stripe sign-in.** Run `stripe login`. Stripe began refusing the command line's test-mode requests partway through the night. Before that, real test-mode purchases, trials, a subscription, a declined card, refunds and a dispute all worked. Not repeated since: a test purchase started from the redesigned product page, and Stripe's own Back link.
3. **Custodia prices.** Set the 10 currencies besides AUD in `docs/catalogue/custodia.csv`. Nothing can go on sale without all 11.
4. **Custodia's production key.** Its release must trust your production signing key. [The Custodia guide](docs/runbooks/custodia-launch.md) prints the exact line to add. I pushed nothing to that repository.
5. **Tax and legal advice.** Have GST, invoice wording, terms and refunds checked.

## What changed

| PR | Result |
| --- | --- |
| [#105](https://github.com/repasscloud/license-server-app/pull/105) | CI runs on every pull request |
| [#106](https://github.com/repasscloud/license-server-app/pull/106) | Monochrome light and dark themes, after Swoovr (#99) |
| [#107](https://github.com/repasscloud/license-server-app/pull/107) | Offline server licences that Custodia accepts (#102) |
| [#108](https://github.com/repasscloud/license-server-app/pull/108) | Concurrent-user, unlimited and trial editions: buying, issuing, upgrading, replacing, downloading (#103) |
| [#109](https://github.com/repasscloud/license-server-app/pull/109) | Stripe made safe for real sales |
| [#110](https://github.com/repasscloud/license-server-app/pull/110) | New public site, store, checkout and order pages (#100) |
| [#111](https://github.com/repasscloud/license-server-app/pull/111) | New customer portal and admin, with order lookup for support (#101) |
| [#112](https://github.com/repasscloud/license-server-app/pull/112) | Launch rehearsal, extra alerts, link previews, guides and this report (#104) |

Codex reviewed each merged PR until it had no findings, and CI passed on each. The existing `repass-*-v1` licences are unchanged, and CurseDelete's real verifier still accepts them.

### Serious problems found and fixed

- **Free licences:** production would have accepted a Stripe test key, so a test card could earn a real licence.
- **Admin access:** administrators with a limited role could open every customer, licence and payment page.
- **Paying twice:** two open checkouts for one order could both be paid.
- **Silent failures:** a paid order that couldn't be delivered, or a licence email that failed, told nobody. Both now alert you.
- **Mixed Stripe records:** test and live IDs were stored together, which would have broken live checkout.
- **Refunds:** they were neither recorded nor explained to the customer.

## What I checked

- 249 automated tests on real PostgreSQL, and 6 on Cloudflare's runtime.
- **Custodia, from an empty database:** buy every edition and the trial, download each licence, install it in Custodia's real server, fill every seat, see the next person refused, free a seat, see them admitted. This used a stand-in for Stripe.
- The commands in the Custodia guide, run as written on a fresh server.
- Upgrading a copy of the live version's database with test data: every licence unchanged.
- Chrome at phone, tablet and desktop widths in both themes, with keyboard and 200% zoom.
- 400 pages and assets for broken links: none. Simulated slow phone, local server: pages appear in about half a second.
- **Production, read-only:** home, store, sign-in and health pages all answer. It still runs the October release, with CurseDelete and send2notify on its store. I did not test buying there.

Screenshots: [public site](docs/ui-review/public-site), [portal and admin](docs/ui-review/portal-admin), [themes](docs/ui-review/themes).

## Try it locally

Needs Node 24+ and PostgreSQL 15+. This uses a new database called `repass_review`.

```zsh
cd /Volumes/LaCie/Developer/license-server-app
npm ci
createdb repass_review
export DATABASE_URL=postgres://$USER@127.0.0.1:5432/repass_review
npm run db:migrate
psql "$DATABASE_URL" -v runtime_password=devonly -f sql/roles.sql

# Local secrets, only if you have none yet
[ -f .dev.vars ] || { cp .dev.vars.example .dev.vars; for k in SIGNING_KEK_V1 APP_DATA_KEY_V1 MACHINE_PEPPER AUTH_PEPPER API_TOKEN_PEPPER; do sed -i '' "s|^$k=.*|$k=$(openssl rand -base64 32)|" .dev.vars; done; }
set -a; source .dev.vars; set +a

npm run db:seed:dev                                                   # CurseDelete and Custodia at made-up prices
npm run admin:bootstrap -- --email you@example.com --name "You"       # prints a code for your authenticator app
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgres://repass_runtime:devonly@127.0.0.1:5432/repass_review
npm run dev
```

Open <http://localhost:8787/store>, `/admin` and `/portal`. Sign-in links are printed in that terminal, not emailed. In the admin, open a customer and choose **Give this customer a licence without payment** to see the portal without Stripe. To test paying, put a Stripe **test** key in `.dev.vars` and follow [the deployment guide](docs/runbooks/deployment.md#51-test-mode).

Run the Custodia rehearsal with `scripts/custodia-rehearsal.sh <path to Custodia>` (needs .NET 10 and Docker).

## Settings for real payments

| Setting | Where | Value |
| --- | --- | --- |
| `STRIPE_MODE` | `wrangler.jsonc`, production | `live`, only when ready |
| `STRIPE_SECRET_KEY` | Cloudflare secret | Restricted **live** key |
| `STRIPE_WEBHOOK_SECRET` | Cloudflare secret | From the **live** webhook endpoint |
| `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` | `wrangler.jsonc`, production | Live portal link |
| `OPERATOR_ALERT_EMAIL` | `wrangler.jsonc` | A mailbox read every day |
| `TEST_PURCHASE_EMAILS` | Cloudflare secret | Remove when going live |
| Staging database ID | `wrangler.jsonc` | Replaces `REPLACE_WITH_STAGING_HYPERDRIVE_ID` |

If the key and `STRIPE_MODE` disagree, checkout closes and the admin says why. **Check this before deploying:** if production has a live key today, checkout will close until you switch the mode.

## Going live

Follow [the go-live checklist](docs/runbooks/go-live.md) in order: staging, backup, deploy, real payments, Custodia, adverts. After the upgrade, rolling back to the old version breaks taxed checkouts (nobody is charged), so fix forward if you can.

## Still open

- **#98 and #104** stay open until staging and production checks are done. #99 to #103 are finished on `dev`; close them when `dev` reaches `main`.
- **Custodia check in CI:** not added, because this session was not allowed to change the CI workflow. The rehearsal script does the same check by hand.
- **Failed refunds** were tested only with a stand-in; Stripe's test mode never sent one.
- **Stripe API version** is pinned to `2026-09-30.endive`. A newer one, `2026-12-16.endive`, exists; there is no need to move before launch.
- **Custodia Standalone** ($299) is not offered, because Custodia's documentation says not to sell it yet.
- Installed Custodia licences can't be switched off remotely. After a refund, the customer is asked to remove the file.
