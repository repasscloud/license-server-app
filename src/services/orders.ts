// Orders as support sees them: one reference, and every step from payment to delivered licence.
// Read-only. Never returns licence contents, activation keys, sign-in links or Stripe payloads.

import type { Db } from '../db/client.ts';
import { notFound } from '../lib/errors.ts';

export const ORDER_STATUSES = ['creating', 'open', 'awaiting_payment', 'needs_review', 'completed', 'partially_refunded', 'refunded', 'disputed', 'expired', 'failed'] as const;

export interface OrderRow {
  id: string; email: string; sku: string; offer_name: string; quantity: number; currency: string; expected_subtotal: number;
  status: string; failure_reason: string | null; livemode: boolean; created_at: Date; completed_at: Date | null; refunded_at: Date | null;
  stripe_checkout_session_id: string | null; purchase_id: string | null; customer_id: string | null; purchase_status: string | null;
}

/** Search by order reference, purchase, licence, Stripe ID or the buyer's email. */
export async function listOrders(db: Db, opts: { q?: string; status?: string; limit?: number; offset?: number } = {}): Promise<OrderRow[]> {
  const q = opts.q?.trim() || null;
  // A refunded order keeps the status it had before; what happened last matters more to support.
  const status = db`CASE WHEN c.refunded_at IS NOT NULL THEN 'refunded' WHEN p.status <> 'completed' THEN p.status ELSE c.status END`;
  return db<OrderRow[]>`
    SELECT c.id, c.email, c.snapshot->'offer'->>'sku' AS sku, c.snapshot->'offer'->>'name' AS offer_name, c.quantity, c.currency, c.expected_subtotal,
           ${status} AS status, c.failure_reason, c.livemode, c.created_at, c.completed_at, c.refunded_at, c.stripe_checkout_session_id,
           p.id AS purchase_id, coalesce(p.customer_id, c.customer_id) AS customer_id, p.status AS purchase_status
    FROM checkouts c LEFT JOIN purchases p ON p.checkout_id = c.id
    WHERE (${q}::text IS NULL OR c.id = ${q} OR p.id = ${q} OR c.email = lower(${q ?? ''}) OR c.stripe_checkout_session_id = ${q} OR c.stripe_payment_ref = ${q}
           OR p.stripe_payment_intent_id = ${q} OR p.stripe_invoice_id = ${q}
           OR EXISTS (SELECT 1 FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id WHERE pl.purchase_id = p.id AND l.id = ${q}))
      AND (${opts.status ?? null}::text IS NULL OR ${status} = ${opts.status ?? null})
    ORDER BY c.created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 200)} OFFSET ${opts.offset ?? 0}`;
}

export interface OrderLicence { license_id: string; status: string; product_name: string; edition_name: string; current_issued_at: Date | null; review_required: boolean }
export interface OrderEmail { id: string; template_key: string; status: string; attempts: number; last_error: string | null; created_at: Date; sent_at: Date | null; delivered_at: Date | null }

export interface OrderStep { label: string; state: 'done' | 'waiting' | 'problem' | 'stopped'; detail: string }

/** Where an order got to, in the order things happen. The first step that isn't done is where to look. */
export function orderSteps(o: Pick<OrderRow, 'status' | 'failure_reason' | 'purchase_id'>, licences: OrderLicence[], emails: OrderEmail[]): OrderStep[] {
  if (o.status === 'refunded' && !o.purchase_id) {
    return [{ label: 'Payment', state: 'stopped', detail: 'The buyer paid, and the payment was refunded in full. No licence was delivered.' }];
  }
  if (o.status === 'expired' || o.status === 'failed') {
    return [{ label: 'Payment', state: 'stopped', detail: `${o.status === 'expired' ? 'The buyer did not finish paying.' : 'Payment did not go through.'} ${o.failure_reason ?? 'The buyer can order again.'}` }];
  }
  if (o.status === 'creating' || o.status === 'open') {
    return [{ label: 'Payment', state: 'waiting', detail: 'No payment has been confirmed. If the buyer says they paid, use “Reconcile open checkouts” on the Payments page.' }];
  }
  if (o.status === 'awaiting_payment') return [{ label: 'Payment', state: 'waiting', detail: 'The bank has not confirmed the payment yet. Ask the buyer not to order again.' }];
  const paid: OrderStep = o.status === 'disputed' ? { label: 'Payment', state: 'problem', detail: 'Confirmed, then disputed with the buyer’s bank. Answer it in Stripe before the deadline.' } : { label: 'Payment', state: 'done', detail: o.status === 'refunded' ? 'Confirmed, then refunded in full.' : o.status === 'partially_refunded' ? 'Confirmed, then refunded in part.' : 'Confirmed.' };
  if (o.status === 'needs_review' || !o.purchase_id) {
    return [paid, { label: 'Licence', state: 'problem', detail: `Paid but held: ${o.failure_reason ?? 'no purchase was recorded'}. Deliver it or refund it.` }];
  }
  const unsigned = licences.filter((l) => !l.current_issued_at).length;
  const ended = [...new Set(licences.filter((l) => l.status !== 'active').map((l) => l.status))];
  const licence: OrderStep = licences.length === 0 ? { label: 'Licence', state: 'problem', detail: 'The purchase has no licence.' }
    : unsigned ? { label: 'Licence', state: 'problem', detail: `${unsigned} of ${licences.length} not signed yet.` }
      : ended.length ? { label: 'Licence', state: 'stopped', detail: `Delivered, now ${ended.join(' and ')}.` }
      : { label: 'Licence', state: 'done', detail: `${licences.length} signed and ready to download.` };
  // A reseller's order confirms to the reseller and to its customer: show the one furthest from arriving.
  const reached = (e: OrderEmail) => (e.status === 'delivered' ? 3 : e.status === 'sent' ? 2 : ['pending', 'sending'].includes(e.status) ? 1 : 0);
  const mail = emails.filter((e) => ['purchase_confirmation', 'partner_order_delivered', 'licence_supplied'].includes(e.template_key)).sort((a, b) => reached(a) - reached(b))[0];
  const sent = !!mail && reached(mail) >= 2;
  const email: OrderStep = !mail ? { label: 'Email', state: 'problem', detail: 'No confirmation email was queued.' }
    : sent ? { label: 'Email', state: 'done', detail: mail.status === 'delivered' ? 'Delivered.' : 'Accepted by the mail service.' }
      : ['pending', 'sending'].includes(mail.status) ? { label: 'Email', state: 'waiting', detail: 'Queued.' }
        : { label: 'Email', state: 'problem', detail: `${mail.status}${mail.last_error ? `: ${mail.last_error}` : ''}. The buyer can still sign in and download.` };
  return [paid, licence, email];
}

export async function getOrder(db: Db, id: string) {
  const [order] = await listOrders(db, { q: id, limit: 1 });
  if (!order || order.id !== id) throw notFound('Order');
  const [licences, invoices, alerts, events] = await Promise.all([
    db<OrderLicence[]>`
      SELECT l.id AS license_id, e.status, pr.name AS product_name, ep.display_name AS edition_name, l.current_issued_at, e.review_required
      FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id JOIN product_majors m ON m.id = e.product_major_id JOIN products pr ON pr.id = m.product_id
      JOIN product_edition_policies ep ON ep.id = e.edition_policy_id WHERE pl.purchase_id = ${order.purchase_id} ORDER BY pl.position`,
    db<{ id: string; number: number; kind: string; total: number; currency: string; issued_at: Date; livemode: boolean }[]>`
      SELECT i.id, i.number, i.kind, i.total, i.currency, i.issued_at, i.livemode FROM customer_invoices i
      WHERE i.purchase_id = ${order.purchase_id} OR i.adjusts_invoice_id IN (SELECT id FROM customer_invoices WHERE purchase_id = ${order.purchase_id}) ORDER BY i.issued_at`,
    db<{ id: string; summary: string; action: string; created_at: Date; resolved_at: Date | null; resolution: string | null }[]>`
      SELECT id, summary, action, created_at, resolved_at, resolution FROM operator_alerts WHERE subject_id IN (${order.id}, ${order.purchase_id}) OR checkout_id = ${order.id} ORDER BY created_at DESC`,
    db<{ id: string; type: string; status: string; outcome: string | null; last_error: string | null; received_at: Date }[]>`
      SELECT id, type, status, outcome, last_error, received_at FROM stripe_events
      WHERE object_id IN (SELECT unnest(ARRAY[c.stripe_checkout_session_id, c.stripe_payment_ref, p.stripe_payment_intent_id, p.stripe_invoice_id]) FROM checkouts c LEFT JOIN purchases p ON p.checkout_id = c.id WHERE c.id = ${order.id}) OR checkout_id = ${order.id}
      ORDER BY received_at LIMIT 50`,
  ]);
  const emails = await db<OrderEmail[]>`
    SELECT id, template_key, status, attempts, last_error, created_at, sent_at, delivered_at FROM email_outbox
    WHERE business_key IN (${`purchase:${order.purchase_id}`}, ${`order_review:${order.id}`}) OR business_key = ANY(SELECT 'refund:' || x FROM jsonb_array_elements_text(${db.json(invoices.map((i) => i.id))}::jsonb) x)
      OR EXISTS (SELECT 1 FROM partner_orders o WHERE o.checkout_id = ${order.id} AND (starts_with(business_key, 'partner_order:' || o.id || ':') OR starts_with(business_key, 'licence_supplied:' || o.id || ':')))
    ORDER BY created_at`;
  return { ...order, steps: orderSteps(order, licences, emails), licences, invoices, emails, alerts, events };
}

/** Orders a signed-in buyer has paid for (or is paying for) that have no licence yet. */
export async function listUndeliveredOrders(db: Db, email: string, livemode: boolean) {
  return db<{ id: string; offer_name: string; status: string; created_at: Date }[]>`
    SELECT id, snapshot->'offer'->>'name' AS offer_name, status, created_at FROM checkouts
    WHERE email = lower(${email}) AND livemode = ${livemode} AND status IN ('awaiting_payment', 'needs_review') AND refunded_at IS NULL ORDER BY created_at DESC LIMIT 20`;
}
