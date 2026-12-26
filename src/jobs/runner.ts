// Background work, driven by Cron Triggers (durable) and best-effort waitUntil kicks after a
// webhook is stored (latency only — never relied upon). Every unit of work is a bounded batch
// sized for the Workers Free CPU (10 ms/invocation) and subrequest (50) limits; anything not
// finished is picked up by the next tick.

import type { Config } from '../config.ts';
import type { Sql } from '../db/client.ts';
import type { MailTransport } from '../integrations/mail.ts';
import type { StripeClient } from '../integrations/stripe.ts';
import { checkDelivery, raiseAlert } from '../services/alerts.ts';
import { systemActor } from '../services/actor.ts';
import { processStripeEvent, stripeActor, reconcileCheckouts, reconcileSubscriptions, RetryLater } from '../services/billing.ts';
import { dispatchEmails, enqueueEmail } from '../services/email.ts';
import { emailManagers } from '../services/grants.ts';
import { claimJobs, completeJob, failJob, type Job } from '../services/jobs.ts';
import { lapseReturns, refundCard } from '../services/partner-returns.ts';
import { purgeRateLimitBuckets } from '../services/rate-limit.ts';
import { syncOffer } from '../services/stripe-sync.ts';

export interface JobDeps {
  sql: Sql;
  config: Config;
  stripe: StripeClient;
  mail: MailTransport;
  log: (msg: string, data?: Record<string, unknown>) => void;
}

export async function runJob(d: JobDeps, job: Job): Promise<void> {
  switch (job.kind) {
    case 'stripe.process_event':
      await processStripeEvent(d.sql, d.config, d.stripe, String(job.payload.eventId));
      return;
    case 'stripe.sync_offer':
      await syncOffer(d.sql, d.stripe, String(job.payload.offerId));
      return;
    case 'partner.refund_card':
      await refundCard(d.sql, d.stripe, String(job.payload.returnId));
      return;
    default:
      throw new Error(`unknown job kind ${job.kind}`);
  }
}

export async function drainJobs(d: JobDeps, limit = 3, kinds?: string[]): Promise<{ done: number; retried: number; dead: number }> {
  const stats = { done: 0, retried: 0, dead: 0 };
  const jobs = await claimJobs(d.sql, limit, kinds);
  for (const job of jobs) {
    try {
      await runJob(d, job);
      await completeJob(d.sql, job.id);
      stats.done++;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const retryAfter = e instanceof RetryLater ? 60 : undefined;
      const r = await failJob(d.sql, job, msg, retryAfter);
      if (r === 'dead') {
        stats.dead++;
        if (job.kind === 'stripe.process_event') await d.sql`UPDATE stripe_events SET status = 'dead' WHERE id = ${String(job.payload.eventId)}`;
      } else stats.retried++;
      // Do not wait for the last retry (about a day): a buyer may be without their licence.
      if (job.kind === 'stripe.process_event' && (r === 'dead' || (job.attempts >= 4 && !(e instanceof RetryLater)))) {
        await raiseAlert(d.sql, d.config, stripeActor('jobs'), {
          kind: 'stripe_event_failed', subjectType: 'stripe_event', subjectId: String(job.payload.eventId), livemode: d.stripe.livemode,
          summary: 'A Stripe event could not be processed', action: `A purchase, renewal or refund may be incomplete. ${r === 'dead' ? 'Fix the cause, then replay the event' : 'It is still being retried'} (Admin > Billing > Stripe events). Reason: ${msg.slice(0, 200)}`,
        });
      }
      d.log('job_failed', { jobId: job.id, kind: job.kind, attempts: job.attempts, outcome: r, error: msg.slice(0, 300) });
    }
  }
  return stats;
}

/** Frequent tick: jobs, email, overdue checkouts. */
export async function frequentTick(d: JobDeps): Promise<Record<string, unknown>> {
  const jobs = await drainJobs(d, 3);
  const mail = await dispatchEmails(d.sql, d.config, d.mail, 3);
  const checkouts = d.config.has('STRIPE_SECRET_KEY') ? await reconcileCheckouts(d.sql, d.config, d.stripe, 1) : [];
  const alerts = await checkDelivery(d.sql, d.config, systemActor('jobs'), d.stripe.livemode);
  return { jobs, mail, checkouts: checkouts.length, alerts };
}

/** Daily tick: reconciliation and retention housekeeping. */
export async function dailyTick(d: JobDeps): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (d.config.has('STRIPE_SECRET_KEY')) {
    out.subscriptions = (await reconcileSubscriptions(d.sql, d.config, d.stripe, 3)).length;
  }
  out.expiringReminders = await queueExpiringReminders(d);
  out.lapsedReturns = await lapseReturns(d.sql, d.config);
  out.rateBuckets = await purgeRateLimitBuckets(d.sql);
  const challenges = await d.sql`DELETE FROM auth_challenges WHERE expires_at < now() - interval '7 days'`;
  const sessions = await d.sql`DELETE FROM auth_sessions WHERE expires_at < now() - interval '30 days'`;
  const idem = await d.sql`DELETE FROM idempotency_records WHERE expires_at < now()`;
  const jobs = await d.sql`DELETE FROM outbox_jobs WHERE status = 'done' AND updated_at < now() - interval '30 days'`;
  // Purge raw Stripe payloads (may contain personal data) after 90 days; keep the event record.
  const events = await d.sql`UPDATE stripe_events SET payload = jsonb_build_object('purged', true) WHERE received_at < now() - interval '90 days' AND NOT (payload ? 'purged')`;
  const mail = await d.sql`DELETE FROM email_outbox WHERE status IN ('sent', 'delivered', 'suppressed', 'bounced') AND created_at < now() - interval '180 days'`;
  Object.assign(out, { challenges: challenges.count, sessions: sessions.count, idempotency: idem.count, jobs: jobs.count, stripePayloadsPurged: events.count, mail: mail.count });
  return out;
}

/**
 * Seven-day expiry notice for terms that will NOT renew automatically (fixed terms, cancelled or
 * unpaid subscriptions). One email per licence per expiry date (business-key idempotency).
 */
async function queueExpiringReminders(d: JobDeps): Promise<number> {
  const rows = await d.sql<{ license_id: string; expires_at: Date; billing_email: string; product: string; slug: string; offline: boolean; customer_id: string; organisation: string; renewal_by: string | null }[]>`
    SELECT l.id AS license_id, e.expires_at, c.billing_email, p.name || ' ' || m.major_version AS product, p.slug, ep.activation_model = 'concurrent_users' AS offline,
      e.customer_id, coalesce(c.organisation_name, c.display_name) AS organisation,
      (SELECT r.partner_id FROM partner_relationships r JOIN partners x ON x.customer_id = r.partner_id AND x.status = 'approved' AND x.kind = 'reseller' WHERE r.partner_id = e.renewal_by AND r.customer_id = e.customer_id AND r.status = 'active') AS renewal_by
    FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id JOIN customers c ON c.id = e.customer_id
    JOIN product_majors m ON m.id = e.product_major_id JOIN products p ON p.id = m.product_id
    JOIN product_edition_policies ep ON ep.id = e.edition_policy_id LEFT JOIN subscriptions s ON s.id = e.subscription_id
    WHERE e.status = 'active' AND e.expires_at BETWEEN now() + interval '6 days' AND now() + interval '7 days'
      AND (s.id IS NULL OR s.cancel_at_period_end OR s.status NOT IN ('active', 'trialing'))
    LIMIT 50`;
  for (const r of rows) {
    const date = r.expires_at.toISOString().slice(0, 10);
    await enqueueEmail(d.sql, d.config, { businessKey: `expiring:${r.license_id}:${date}`, templateKey: r.offline ? 'server_licence_expiring' : 'subscription_expiring', to: r.billing_email,
      vars: { licenseId: r.license_id, productSummary: r.product, expiresAt: date, storeUrl: new URL(`/store/products/${encodeURIComponent(r.slug)}`, d.config.publicBaseUrl).href } });
  }
  // The partner that handles the renewal hears it too.
  if (d.config.partnersEnabled) for (const r of rows.filter((x) => x.renewal_by)) {
    const date = r.expires_at.toISOString().slice(0, 10);
    await d.sql.begin((tx) => emailManagers(tx, d.config, r.renewal_by!, `partner_renewal:${r.license_id}:${date}`, 'partner_renewal_due', { productSummary: r.product, organisationName: r.organisation, expiresAt: date, licenseId: r.license_id,
      orderUrl: new URL(`/portal/partner/${r.renewal_by}/orders/new?customer=${r.customer_id}`, d.config.publicBaseUrl).href }));
  }
  return rows.length;
}
