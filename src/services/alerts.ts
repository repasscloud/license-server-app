// Things an operator must act on (a paid order that could not be delivered, a dispute with a
// deadline). Stored, shown on the admin overview and emailed once. One open alert per problem.

import type { Config } from '../config.ts';
import type { Db, Sql } from '../db/client.ts';
import { conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { enqueueEmail } from './email.ts';

export interface AlertInput {
  kind: 'order_not_delivered' | 'duplicate_payment' | 'stripe_event_failed' | 'webhooks_not_arriving' | 'dispute_opened' | 'refund_failed' | 'email_not_delivered' | 'email_queue_stalled' | 'job_stopped' | 'return_waiting' | 'refund_after_return';
  subjectType: string;
  subjectId: string;
  livemode: boolean;
  /** No personal data: this text is emailed and audited. */
  summary: string;
  action: string;
  dueAt?: Date | null;
  /** The order it concerns, when that isn't the subject. */
  checkoutId?: string | null;
}

export async function raiseAlert(db: Db, config: Config, actor: Actor, a: AlertInput): Promise<void> {
  const id = newId('alt');
  const added = await db`
    INSERT INTO operator_alerts (id, kind, subject_type, subject_id, livemode, summary, action, due_at, checkout_id)
    VALUES (${id}, ${a.kind}, ${a.subjectType}, ${a.subjectId}, ${a.livemode}, ${a.summary}, ${a.action}, ${a.dueAt ?? null}, ${a.checkoutId ?? null})
    ON CONFLICT (kind, subject_id) WHERE resolved_at IS NULL DO NOTHING RETURNING id`;
  if (!added.length) return;
  await audit(db, actor, { action: 'alert.raised', outcome: 'failure', resourceType: a.subjectType, resourceId: a.subjectId, detail: { alertId: id, kind: a.kind, summary: a.summary } });
  await enqueueEmail(db, config, {
    businessKey: `alert:${id}`, templateKey: 'operator_alert', to: config.operatorAlertEmail,
    vars: { summary: `${a.livemode ? '' : '[test mode] '}${a.summary}`, action: a.action, subject: `${a.subjectType} ${a.subjectId}`,
      due: a.dueAt ? `. Respond before ${a.dueAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '', adminUrl: new URL('/admin', config.publicBaseUrl).href },
  });
}

/** Emails a customer needs to use, renew or stop using what they paid for. Sign-in links are left out: they expire and can be requested again. */
const CUSTOMER_EMAILS = ['purchase_confirmation', 'order_under_review', 'refund_confirmation', 'licence_updated', 'payment_receipt', 'subscription_renewed',
  'subscription_payment_failed', 'subscription_expiring', 'server_licence_expiring', 'entitlement_revoked',
  'partner_order_delivered', 'partner_invoice', 'licence_supplied', 'partner_return', 'partner_ended', 'licence_handover', 'partner_renewal_due'];

/**
 * Failures no request will ever report: a customer email or a background job that gave up, or a queue
 * that has stopped moving. Each is raised once, even if closed by hand, and closed once it succeeds.
 */
export async function checkDelivery(sql: Sql, config: Config, actor: Actor, livemode: boolean): Promise<number> {
  const names = JSON.stringify(CUSTOMER_EMAILS);
  const failed = await sql<{ kind: 'email_not_delivered' | 'job_stopped'; id: string; name: string; status: string }[]>`
    SELECT * FROM (
      SELECT 'email_not_delivered' AS kind, e.id, e.template_key AS name, e.status FROM email_outbox e
      WHERE e.status IN ('dead', 'uncertain', 'bounced', 'suppressed') AND e.created_at > now() - interval '14 days'
        AND e.template_key IN (SELECT jsonb_array_elements_text(${names}::text::jsonb))
      UNION ALL SELECT 'job_stopped', j.id::text, j.kind, j.status FROM outbox_jobs j WHERE j.status = 'dead' AND j.kind <> 'stripe.process_event') x
    WHERE NOT EXISTS (SELECT 1 FROM operator_alerts a WHERE a.kind = x.kind AND a.subject_id = x.id) LIMIT 3`;
  for (const f of failed) {
    await raiseAlert(sql, config, actor, f.kind === 'job_stopped'
      ? { kind: f.kind, subjectType: 'job', subjectId: f.id, livemode, summary: `A background job gave up (${f.name})`, action: 'Read its error on Admin > Payments, fix the cause, then retry it.' }
      : { kind: f.kind, subjectType: 'email', subjectId: f.id, livemode, summary: `A customer email was not delivered (${f.name.replaceAll('_', ' ')}: ${f.status})`,
        action: 'Read its error on Admin > Email, then retry it or contact the customer. They can still sign in and download.' });
  }
  // A retry moves the due time forward, so an email that keeps failing is judged by its age instead.
  const [q] = await sql<{ stalled: boolean; open: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM email_outbox WHERE (status IN ('pending', 'sending', 'failed') AND next_attempt_at < now() - interval '1 hour')
             OR (status = 'failed' AND attempts >= 3 AND created_at < now() - interval '1 hour')) AS stalled,
           EXISTS (SELECT 1 FROM operator_alerts WHERE kind = 'email_queue_stalled' AND resolved_at IS NULL) AS open`;
  if (q!.stalled && !q!.open) {
    await raiseAlert(sql, config, actor, { kind: 'email_queue_stalled', subjectType: 'email_queue', subjectId: 'email_queue', livemode, summary: 'Emails have been waiting for over an hour',
      action: 'Check on Admin > Email that sending is set up and moving, and that the scheduled job is running in Cloudflare.' });
  } else if (!q!.stalled && q!.open) await clearAlerts(sql, actor, 'email_queue', 'the queue is moving again');
  const recovered = await sql<{ subject_id: string }[]>`
    SELECT a.subject_id FROM operator_alerts a LEFT JOIN email_outbox e ON e.id = a.subject_id LEFT JOIN outbox_jobs j ON j.id::text = a.subject_id AND a.kind = 'job_stopped'
    WHERE a.resolved_at IS NULL AND ((a.kind = 'email_not_delivered' AND e.status IN ('sent', 'delivered')) OR (a.kind = 'job_stopped' AND j.status = 'done')) LIMIT 20`;
  for (const r of recovered) await clearAlerts(sql, actor, r.subject_id, 'succeeded on retry');
  return failed.length;
}

/** Close every open alert about a subject because the problem has been dealt with. */
export async function clearAlerts(db: Db, actor: Actor, subjectId: string, resolution: string): Promise<void> {
  const rows = await db<{ id: string; subject_type: string }[]>`
    UPDATE operator_alerts SET resolved_at = now(), resolved_by = ${actor.label}, resolution = ${resolution}
    WHERE subject_id = ${subjectId} AND resolved_at IS NULL RETURNING id, subject_type`;
  for (const r of rows) await audit(db, actor, { action: 'alert.resolved', resourceType: r.subject_type, resourceId: subjectId, detail: { alertId: r.id, resolution } });
}

export async function resolveAlert(sql: Sql, actor: Actor, id: string, resolution: unknown) {
  requirePermission(actor, 'webhooks:reconcile');
  const text = typeof resolution === 'string' ? resolution.trim() : '';
  if (text.length < 3 || text.length > 500) throw invalid('Say what was done (3 to 500 characters)');
  return sql.begin(async (tx) => {
    const [a] = await tx<{ subject_type: string; subject_id: string; resolved_at: Date | null }[]>`SELECT subject_type, subject_id, resolved_at FROM operator_alerts WHERE id = ${id} FOR UPDATE`;
    if (!a) throw notFound('Alert');
    if (a.resolved_at) throw conflict('This alert is already resolved');
    await tx`UPDATE operator_alerts SET resolved_at = now(), resolved_by = ${actor.label}, resolution = ${text} WHERE id = ${id}`;
    await audit(tx, actor, { action: 'alert.resolved', resourceType: a.subject_type, resourceId: a.subject_id, detail: { alertId: id, resolution: text } });
    return { id, status: 'resolved' };
  });
}

export async function listAlerts(db: Db, opts: { includeResolved?: boolean; limit?: number } = {}) {
  return db<{ id: string; kind: string; subject_type: string; subject_id: string; livemode: boolean; summary: string; action: string; due_at: Date | null; created_at: Date; resolved_at: Date | null; resolved_by: string | null; resolution: string | null }[]>`
    SELECT * FROM operator_alerts WHERE ${opts.includeResolved ?? false} OR resolved_at IS NULL
    ORDER BY resolved_at IS NOT NULL, due_at NULLS LAST, created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 200)}`;
}
