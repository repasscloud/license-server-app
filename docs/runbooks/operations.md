# Operations runbook

## Daily health

- Admin → **Overview** shows dead jobs, email needing attention, failed Stripe events, drifted mappings, entitlements needing review, and missing configuration.
- `rp GET /system/health | jq .` (see [terminal-admin-api.md](terminal-admin-api.md)).
- Cloudflare dashboard → Worker → **Logs** / Metrics: look for `outcome = exceededCpu`, `exception`, and the `cpuTime` distribution.

## Finding an order

Ask the buyer for the reference on their order page (`chk_…`). In **Admin > Orders**, search for it, or for their email, a licence ID or a Stripe ID. **Where it got to** lists payment, licence and email in order; start at the first one that isn't done.

| It says | Do |
| --- | --- |
| Payment waiting | If the buyer has a receipt, run **Reconcile open checkouts** on the Payments page |
| Payment waiting for the bank | Wait. Ask the buyer not to order again |
| Licence problem | The order was paid but held. Fix the cause and replay the Stripe event, or refund it in Stripe |
| Email problem | Retry it on the Email page. The buyer can already sign in and download |
| Payment problem, disputed | Answer or accept the dispute in Stripe before the deadline in the alert on the same page |

The page never shows licence contents, activation keys or sign-in links. The API equivalent is `GET /api/admin/v1/orders/{id}` (scope `checkouts:read`). Each admin page needs the same read permission as its API; a role without it gets a "no access" page.

## Stripe webhooks and reconciliation

| Symptom | Action |
| --- | --- |
| Event `failed` / `dead` | Read `last_error`, fix the cause (for example a missing mapping), then **Replay** (UI) or `POST /webhooks/stripe/events/{id}/replay`. Replays are idempotent. |
| Customer paid, no licence | `POST /webhooks/reconcile {"kind":"checkouts"}`. This re-fetches open checkouts from Stripe and fulfils completed ones. |
| Missed events (outage, misconfigured endpoint) | `POST /webhooks/reconcile {"kind":"backfill","sinceSeconds":<unix>}`. This pulls from the Stripe Events API (authenticated by our API key) and stores unseen events. |
| Subscription out of sync | `POST /subscriptions/{sub_…}/reconcile`, or `{"kind":"subscriptions"}`. Also runs daily. |
| Checkout `needs_review` | It was paid but not delivered. See **Operator alerts** below. |
| Entitlement `review_required` | A partial refund, a dispute (policy `review`) or a dispute closure. Decide whether to revoke or keep. To keep it, use **Mark reviewed** on the licence page, or `POST /licenses/{id}/amend {"clearReview":true,"reason":"…"}`. |

The Stripe webhook signing secret rotates in the Stripe dashboard (roll secret), then `wrangler secret put STRIPE_WEBHOOK_SECRET`. Stripe signs with both old and new secrets during the roll window. The verifier accepts any `v1` signature that matches the configured secret.

## Operator alerts

**Action needed** on `/admin` (or `GET /alerts`) lists what a person must deal with. Each alert is also emailed once to `OPERATOR_ALERT_EMAIL`. Most close themselves when the cause is gone; otherwise resolve them with a note saying what was done.

| Alert | What to do |
| --- | --- |
| `duplicate_payment` | The customer paid twice for the same thing. Refund the payment named in the alert in Stripe. A full refund closes it. |
| `order_not_delivered` | Paid, but the order doesn't match what we offered. Either fix the cause and **Replay** the event, or refund it in Stripe. The customer has been told not to pay again. |
| `stripe_event_failed` | An event failed four times. Read the error, fix the cause and replay it. |
| `webhooks_not_arriving` | A paid order was only found by the reconciliation job. Check the endpoint's URL, events and signing secret in Stripe, then run a backfill. |
| `dispute_opened` | Answer or accept it in Stripe before the due date. |
| `refund_failed` | The bank returned a refund. Pay the customer back another way. |
| `refund_after_return` | A reseller returned an order for credit, and the card payment was then also refunded or reversed. The credit was taken back automatically. Check the partner's page and settle any difference. |
| `email_not_delivered` | An email about a purchase, licence or subscription failed for good. Retry it on the Email page or contact the customer; they can still sign in and download. |
| `email_queue_stalled` | Emails have waited over an hour. Check the MailerSend token and quota, and the scheduled job in Cloudflare. |
| `job_stopped` | A background job gave up. Read its error on the Payments page, fix the cause and retry it. |

**Who answers:** whoever reads `OPERATOR_ALERT_EMAIL`. Name that person and a stand-in before launch. Aim to answer `order_not_delivered`, `duplicate_payment` and `email_not_delivered` the same working day, and disputes before their deadline. Alerts are sent through MailerSend too, so during an email outage only the admin overview shows them. Check it daily.

One backfill reads up to 500 events, newest first. If the answer has a `next` value, run it again with the same `sinceSeconds` and `"after": "<next>"` until `next` is null. The admin page offers **Continue Stripe backfill**.

## Taking an offer off sale

Open the offer and choose **Back to draft**. New orders stop at once. Buyers already on Stripe's payment page can still finish and are served. Licences already sold, downloads and invoices are not affected. Publish it again when it's fixed.

To stop a whole product, set the product to private or its major version to closed for sales. To stop everything, see [Taking real payments](deployment.md#52-taking-real-payments).

## Resellers on payment terms

Everything is on the partner's page (**Partners**, then the reseller), and in the API under `/partners/:id/account`.

- **Set terms:** 0 days means a card payment with each order. With days and no limit, we invoice first and issue the licence when you record the
  payment. With days and a limit (an account), licences are issued at once until the limit is reached.
- **Bank details:** set `PARTNER_PAYMENT_INSTRUCTIONS` in `wrangler.jsonc`. It is printed on unpaid invoices. While it is empty, invoices ask the
  reseller to contact support.
- **Record a payment** only once the money is in the bank. Recording the last of an invoice issues a waiting licence straight away.
- **Recorded by mistake:** use **Take back** and give a reason. A licence that the payment released stays valid, so revoke it separately if needed.
- **Overdue:** an overdue invoice stops new invoiced orders, but not card orders. Suspend the reseller to stop both. A suspended reseller still sees
  what it owes.

## Returns from resellers

- **Within 7 days of delivery** the reseller logs it and it is settled at once: the card is refunded, or the amount comes off what they owe.
  Money that was already paid by bank, or from credit, becomes account credit in full.
- **After 7 days** you get an alert. Approve or decline it on the partner's page. Approving turns what they paid into account credit, less the fee
  Stripe charged for that payment.
- Either way the licence ends. An offline licence file keeps working until it is removed, so the reseller confirms that it was.
- **Credit** is used first on their next order. To send it to their bank instead, make the transfer, then record it under **Account credit**.
- **A card refund that Stripe keeps refusing** raises "A background job gave up (partner.refund_card)". Fix the cause, then retry the job.

## Commission for referral and sales partners

A sale counts when the buyer uses the partner's link, or enters its code on the order form. The rate at that moment is kept. The
commission waits 7 days, then counts. A refund or dispute reduces it at once, even after you paid it: it then comes off later commission.

**Admin → Partners** lists the commission to pay. To pay a partner:

1. Get its tax invoice. Our amounts are without GST. Add GST only if its invoice charges GST.
2. Send the money from the bank. This system never sends money.
3. On the partner's page, record the amount **without GST** and the bank reference. **Take back** undoes a mistaken record.

A partner's own organisation earns nothing on its own purchases. We compare the buyer's email and account with the partner's
people, so check any sale that still looks like the partner's own before you pay it. The audit log shows what was refused, as
`commission.own_purchase`. Partners never see who bought.

## Ending a partnership, or moving a customer to another partner

**Admin → Partners → the partner → End the partnership** is permanent and needs a fresh code. It:

- ends its work with every customer, its extra access, its open invitations and its ordering;
- leaves every licence working, and makes us the contact for them;
- emails the managers of each customer, without your reason;
- leaves what it owes due. It can still sign in to see and pay that. Record payments as usual.

**First cancel its invoiced orders that have no licence yet.** Once the partnership ends we cannot deliver them, so nobody should pay for them.

To pause a partner instead, use **Suspend**. While it is suspended, its customers see our support address.

Customers do the rest themselves in the portal, under **Partners and access**: stop working with one partner, or move help, or
renewals, for chosen licences to another partner that they already work with. Never move these for a customer because of an
email or a matching domain. If a customer cannot sign in, restore an owner's access first.

**Download its licences (CSV)** on the partner's page shows who supplied, supports and renews each licence. Take a copy before
you end a partnership. Afterwards, the last two columns should name RePass Cloud or the new partner, never the one that left.

## Email (MailerSend)

| Status | Meaning | Action |
| --- | --- | --- |
| `pending` / `failed` | Queued, or a retryable error with backoff | None. Retries continue automatically (up to 10 attempts). |
| `dead` | Permanent error (4xx), the template is missing, or retries are exhausted | Fix the cause (for example verify the domain or the template), then **Retry**. |
| `uncertain` | Timed out after sending, so MailerSend *may* have accepted it | Search MailerSend Activity for the recipient and time, then **Mark sent** or **Mark not sent**. Not-sent can then be retried. |
| `sent` | Accepted by MailerSend | Delivery is confirmed only if the webhook is configured (`delivered`). |
| `bounced` / `suppressed` | A hard bounce or complaint; the recipient is suppressed | Correct the customer's email address, then delete the suppression row if appropriate. |

To rotate the MailerSend token: create a new scoped token, `wrangler secret put MAILERSEND_API_TOKEN`, check `/admin/email` for successful sends, then revoke the old token in MailerSend.

## Dead jobs

`GET /jobs?status=dead`: inspect `last_error`, fix, then `POST /jobs/{id}/retry`. Job kinds are `stripe.process_event`, `stripe.sync_price`, `stripe.sync_offer` and `stripe.archive_price`.

## Secret rotation summary

| Secret | Effect of rotation | Procedure |
| --- | --- | --- |
| `SIGNING_KEK_V<n>` | None for clients | See [signing-keys.md](signing-keys.md) (add V2, rewrap, remove V1) |
| `APP_DATA_KEY_V<n>` | Encrypted TOTP secrets, pending key reveals and queued email payloads need the old version until re-encrypted | Add `APP_DATA_KEY_V2` and switch `APP_DATA_KEY_ACTIVE_VERSION`. Keep V1 until queued email drains and the 30-day reveals expire. Admins re-enrol TOTP, or a superadmin uses *Reset authenticator*, before V1 is removed. |
| `MACHINE_PEPPER` | **Invalidates every activation key and client secret.** Clients would need re-activation. | Avoid. Rotate only after a confirmed leak, then mass-rotate activation keys (support) and accept that Business devices must re-activate. |
| `AUTH_PEPPER` | Signs everyone out; outstanding login links stop working; rate-limit and recipient hashes reset | Safe at any time. |
| `API_TOKEN_PEPPER` | **Invalidates every API token** | Re-issue tokens afterwards. |
| Stripe secret key | — | Roll in Stripe, then `wrangler secret put STRIPE_SECRET_KEY` |
| Database runtime password | — | `ALTER ROLE repass_runtime PASSWORD …`, then `wrangler hyperdrive update … --connection-string=…` |

## Incident response (general)

1. Contain: revoke the API tokens involved (`/admin/access`), disable admins or service accounts, mark keys compromised, and rotate the relevant secret from the table above.
2. Preserve evidence: `audit_events` is append-only. Export the time window: `rp GET '/audit?limit=500&beforeId=…'`.
3. Assess customer impact, including licences issued during the window (`license_issuances`).
4. Notify as required. Australian Privacy Act Notifiable Data Breaches scheme obligations may apply to personal information; obtain legal advice. This software makes no compliance claims.

## Audit review

Review weekly: `api_token.ip_denied`, `admin.mfa_failed`, `machine.* outcome=failure` spikes (key guessing), `entitlement.revoked`, `signing_key.*`, `admin.*`, and `alert.*`.

## Privacy and retention

- Licences contain no email addresses: only the customer ID, plus an organisation or person name.
- Activations store only the client-supplied opaque `deviceId` and timestamps. Non-device editions store no device data.
- IP addresses are stored only as HMAC hashes (rate limits, audit).
- Retention (daily job): raw Stripe event payloads are purged after 90 days; sent email rows after 180 days; expired sessions and challenges after 30 and 7 days; rate-limit buckets after 1 day. Audit events are append-only. To purge entries older than 400 days, the owner role runs `SET app.audit_purge = 'on'; DELETE FROM audit_events WHERE occurred_at < now() - interval '400 days';` in a deliberate maintenance action.
- Customer deletion requests: entitlements and licences referencing a customer are commercial records. Anonymise the customer row (`display_name`, `organisation_name`, `billing_email`, `tax_id`) and remove portal members instead of deleting. Obtain legal advice on retention obligations (for example tax records).

## Free-plan limits

Measured on the implementer's machine. Verify with production telemetry.

| Resource | Free limit | This application |
| --- | --- | --- |
| CPU per request | 10 ms | Warm: Business activation 0.84 ms p50 / 4.3 ms p95; renew 1.1 / 4.8 ms; admin API ~1 ms p50. **Cold first request per isolate: ~20 ms**, relying on Cloudflare's documented per-isolate tolerance for infrequent overruns (`docs/perf/cpu-latest.json`). |
| CPU per cron | 10 ms | Bounded batches (3 jobs, 3 emails, 1 checkout reconcile per tick). Each job with signing is ≤ ~5 ms warm. |
| Requests/day | 100,000 | Plus about 720 cron invocations/day |
| Hyperdrive queries/day | 100,000 | Measured statements: Business activation 12, re-activation 11, renew 9. Estimated from code: admin API call ~6, portal page ~5–10, idle cron tick ~3 (~2.2k/day). **Budget: roughly 7–8k machine operations/day.** |
| Subrequests | 50 per invocation | ≤ 5 database connections plus ≤ 3 provider calls per request; job batches stay well under 50 |
| Cron Triggers | 5 per account | 2 used |

**When to move to Workers Paid ($5/month at the time of writing, verify current pricing).** Upgrade if `exceededCpu` outcomes appear in Workers Logs or Analytics more than occasionally, or if Hyperdrive approaches 100k queries/day. No code change is required. Optionally set `limits.cpu_ms` and raise batch sizes. Do not switch without the owner's approval.
