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
  kind: 'order_not_delivered' | 'duplicate_payment' | 'stripe_event_failed' | 'webhooks_not_arriving' | 'dispute_opened' | 'refund_failed';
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
