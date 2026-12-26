// Returns a reseller logs for its orders. Within 7 days it gets everything back at once. Later, staff decide,
// and it gets account credit less the card processing cost. Either way the customer's licence ends, so once the customer
// has moved the licence to someone else, the customer must agree first. The money always belongs to the seller.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { retryDeadlock, type Db, type Sql, type Tx } from '../db/client.ts';
import { StripeError, type StripeClient } from '../integrations/stripe.ts';
import { longDate } from '../lib/dates.ts';
import { AppError, conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { money } from '../lib/money.ts';
import { BILLING, MANAGERS, requireFreshMfa, requireMembership, requirePartnersEnabled } from './access.ts';
import { requireHighRisk, systemActor, type Actor } from './actor.ts';
import { clearAlerts, raiseAlert } from './alerts.ts';
import { audit } from './audit.ts';
import { enqueueEmail } from './email.ts';
import { emailManagers } from './grants.ts';
import { issueRefundRecord } from './invoices.ts';
import { enqueueJob } from './jobs.ts';
import { lockReplacementChains, revokeInTx } from './licensing.ts';
import { addEntry, billingEmail, lockOrder, movedAway, nameOf, orderUrl, stillWorksTogether, type LockedOrder } from './partner-orders.ts';
import { openPartnerWorkspace } from './workspaces.ts';

export const RETURN_DAYS = 7;
/** How long the customer has to answer. After that nothing changes. */
export const ANSWER_DAYS = 14;

export const ReturnInput = z.object({
  reason: z.string().trim().min(1, 'Say why it is returned').max(500),
  /** We cannot switch off a licence file that works offline, so the reseller confirms it is gone, or the customer if it moved the licence. */
  removed: z.boolean().default(false),
}).strict();
export const DecideInput = z.object({ decision: z.enum(['approve', 'decline']), note: z.string().trim().min(1, 'Add a note').max(500) }).strict();

interface Split { refund: number; off: number; credit: number; cost: number }

/** Where the money goes: what was unpaid is no longer owed, the rest goes back to the card or becomes credit. */
function split(o: LockedOrder, inTime: boolean, cost: number): Split {
  const card = o.payment === 'card' ? o.total - o.credit : 0;
  const paid = o.total - o.owed;
  if (inTime) return { refund: card, off: o.owed, credit: paid - card, cost: 0 };
  const kept = Math.min(cost, card);
  return { refund: 0, off: o.owed, credit: paid - kept, cost: kept };
}

/** Written to the reseller, or about it for staff. */
export function outcomeText(s: Split, currency: string, staff = false): string {
  const your = staff ? 'their' : 'your', you = staff ? 'they' : 'you';
  const m = (n: number) => money(n, currency);
  return [
    ...(s.refund ? [`${m(s.refund)} goes back to ${your} card, usually within 10 business days.`] : []),
    ...(s.off ? [`${m(s.off)} comes off what ${you} owe.`] : []),
    ...(s.credit ? [`${m(s.credit)} is added to ${your} account credit.`] : []),
    ...(s.cost ? [`We keep the card processing cost of ${m(s.cost)}.`] : []),
  ].join(' ');
}

/** What Stripe charged us to process a payment, in the currency of the order. */
async function processingCost(stripe: StripeClient, paymentIntentId: string, paid: number): Promise<number> {
  try {
    const pi = await stripe.request<{ latest_charge: { balance_transaction: { fee: number; amount: number } | null } | null }>('GET', `/v1/payment_intents/${paymentIntentId}`, { expand: ['latest_charge.balance_transaction'] });
    const b = pi.latest_charge?.balance_transaction;
    // The fee is in our settlement currency, so it is taken as a share of the payment.
    if (b && b.amount > 0) return Math.round((b.fee * paid) / b.amount);
  } catch (e) {
    if (!(e instanceof StripeError)) throw e;
  }
  throw new AppError('provider_unavailable', 'We could not look up the processing cost. Please try again shortly.');
}

/** Log a return. If the customer moved the licence, or left, it decides first, whatever the age of the order. */
export async function requestReturn(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, partnerId: string, orderId: string, raw: unknown, now = new Date()): Promise<{ returnId: string; done: boolean; waitsFor: 'customer' | 'staff' | null }> {
  await openPartnerWorkspace(sql, config, actor, partnerId, BILLING);
  const input = ReturnInput.parse(raw);
  const [seen] = await sql<{ delivered_at: Date | null; paid: number; pi: string | null; livemode: boolean }[]>`
    SELECT o.delivered_at, o.total - o.credit AS paid, p.stripe_payment_intent_id AS pi, o.livemode FROM partner_orders o LEFT JOIN purchases p ON p.id = o.purchase_id WHERE o.id = ${orderId} AND o.partner_id = ${partnerId}`;
  if (!seen) throw notFound('Order');
  if (seen.livemode !== stripe.livemode) throw conflict(`This order cannot be returned here. Contact ${config.supportEmail}.`);
  const inTime = !!seen.delivered_at && now.getTime() <= seen.delivered_at.getTime() + RETURN_DAYS * 86_400_000;
  const cost = !inTime && seen.pi ? await processingCost(stripe, seen.pi, seen.paid) : 0;
  await lapseReturns(sql, config, now, orderId);
  return retryDeadlock(() => sql.begin(async (tx) => {
    const o = await lockOrder(tx, orderId);
    const [open] = await tx<{ status: string }[]>`SELECT status FROM partner_returns WHERE order_id = ${orderId} AND status <> 'declined'`;
    if (open?.status === 'customer') throw conflict('You already asked to return this order. The customer has not answered yet.');
    if (open?.status === 'requested') throw conflict('You already asked to return this order. We are checking it.');
    await assertReturnable(tx, config, o, now);
    const ask = await needsCustomer(tx, config, o);
    if (!ask && !input.removed) throw invalid('Confirm that the licence file and activation key are removed from every computer and server');
    const status = ask ? 'customer' as const : inTime ? 'done' as const : 'requested' as const;
    const returnId = newId('prr'), s = split(o, inTime, cost);
    await tx`INSERT INTO partner_returns (id, order_id, partner_id, status, reason, refund, off, credit, cost, requested_by, requested_at, decided_by, decided_at, in_time, customer_asked_at)
             VALUES (${returnId}, ${orderId}, ${partnerId}, ${status}, ${input.reason}, ${s.refund}, ${s.off}, ${s.credit}, ${s.cost}, ${actor.label}, ${now}, ${status === 'done' ? actor.label : null}, ${status === 'done' ? now : null}, ${inTime}, ${ask ? now : null})`;
    await audit(tx, actor, { action: 'partner.return_requested', resourceType: 'partner_order', resourceId: orderId, detail: { partnerId, returnId, inTime, ...s, filesRemoved: input.removed } });
    if (status === 'customer') await askCustomer(tx, config, actor, o, returnId, input.reason, now);
    else if (status === 'done') await settle(tx, config, actor, o, returnId, s, now);
    else await alertStaff(tx, config, actor, o, returnId);
    return { returnId, done: status === 'done', waitsFor: status === 'customer' ? 'customer' : status === 'requested' ? 'staff' : null };
  }));
}
const alertStaff = (tx: Tx, config: Config, actor: Actor, o: LockedOrder, returnId: string) => raiseAlert(tx, config, actor, { kind: 'return_waiting', subjectType: 'partner_return', subjectId: returnId, livemode: o.livemode, summary: 'A reseller asked for a late return',
  action: `Order ${o.id} was delivered more than ${RETURN_DAYS} days ago. Approve or decline the return on the partner's page (${o.partner_id}).` });

/** Staff decide a late return. The amounts are worked out again, because an invoice may have been paid meanwhile. */
export async function decideReturn(sql: Sql, config: Config, actor: Actor, returnId: string, raw: unknown, now = new Date()): Promise<{ status: 'done' | 'declined' | 'customer' }> {
  requireHighRisk(actor, 'partners:manage');
  const input = DecideInput.parse(raw);
  return retryDeadlock(() => sql.begin(async (tx) => {
    const { o, r } = await lockReturn(tx, returnId);
    if (r.status === 'customer') throw conflict('This return waits for the customer to agree');
    if (r.status !== 'requested') throw conflict('This return was already decided');
    if (input.decision === 'approve') {
      await assertReturnable(tx, config, o, now);
      if (!r.customer_agreed_at && await needsCustomer(tx, config, o)) {
        // The licence moved while the return waited for us. Only the customer can agree to end it now.
        await tx`UPDATE partner_returns SET status = 'customer', customer_asked_at = ${now} WHERE id = ${returnId}`;
        await clearAlerts(tx, actor, returnId, 'the customer is asked first');
        await askCustomer(tx, config, actor, o, returnId, r.reason, now);
        return { status: 'customer' as const };
      }
      await finish(tx, config, actor, o, returnId, split(o, false, r.cost), input.note, now);
    } else await decline(tx, config, actor, o, returnId, input.note, `We could not accept this return: ${input.note}`, 'partner.return_declined', now);
    await clearAlerts(tx, actor, returnId, `return ${input.decision}d`);
    return { status: input.decision === 'approve' ? 'done' as const : 'declined' as const };
  }));
}

export const AnswerInput = z.object({ decision: z.enum(['approve', 'decline']), removed: z.boolean().default(false) }).strict();
/** The customer decides whether a licence that it moved may be returned. Agreeing ends it, so that needs a code. */
export async function answerReturn(sql: Sql, config: Config, actor: Actor, customerId: string, returnId: string, raw: unknown, now = new Date()): Promise<{ status: 'done' | 'declined' | 'requested' }> {
  requirePartnersEnabled(config);
  const input = AnswerInput.parse(raw);
  await requireMembership(sql, actor, customerId, MANAGERS);
  if (!(await sql`SELECT 1 FROM partner_returns r JOIN partner_orders o ON o.id = r.order_id WHERE r.id = ${returnId} AND o.customer_id = ${customerId} AND r.customer_asked_at IS NOT NULL`).length) throw notFound('Return');
  return retryDeadlock(() => sql.begin(async (tx) => {
    const { o, r } = await lockReturn(tx, returnId);
    await requireMembership(tx, actor, customerId, MANAGERS);
    if (r.status !== 'customer') throw conflict('This return was already answered');
    if (r.customer_asked_at!.getTime() + ANSWER_DAYS * 86_400_000 < now.getTime()) throw conflict(`This request ended after ${ANSWER_DAYS} days without an answer. Your licence has not changed.`);
    if (input.decision === 'decline') {
      await decline(tx, config, actor, o, returnId, 'The customer did not agree.', 'The customer did not agree to this return, so nothing is refunded.', 'partner.return_customer_declined', now);
      return { status: 'declined' as const };
    }
    requireFreshMfa(actor);
    if (!input.removed) throw invalid('Confirm that the licence file and activation key are removed from every computer and server');
    await assertReturnable(tx, config, o, now);
    await tx`UPDATE partner_returns SET status = 'requested', customer_agreed_at = ${now}, customer_agreed_by = ${actor.id} WHERE id = ${returnId}`;
    await audit(tx, actor, { action: 'partner.return_customer_approved', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, returnId, customerId, filesRemoved: true } });
    if (!r.in_time) { await alertStaff(tx, config, actor, o, returnId); return { status: 'requested' as const }; }
    await finish(tx, config, actor, o, returnId, split(o, true, 0), null, now);
    return { status: 'done' as const };
  }));
}

/** Requests that the customer left unanswered end by themselves. The licence stays, and nothing is refunded. */
export async function lapseReturns(sql: Sql, config: Config, now = new Date(), orderId: string | null = null): Promise<number> {
  const before = new Date(now.getTime() - ANSWER_DAYS * 86_400_000);
  const rows = await sql<{ id: string }[]>`SELECT id FROM partner_returns WHERE status = 'customer' AND customer_asked_at < ${before} AND (${orderId}::text IS NULL OR order_id = ${orderId}) ORDER BY customer_asked_at LIMIT 50`;
  let ended = 0;
  for (const w of rows) await sql.begin(async (tx) => {
    const { o, r } = await lockReturn(tx, w.id);
    if (r.status !== 'customer' || r.customer_asked_at! >= before) return; // answered just now
    await decline(tx, config, systemActor(), o, w.id, `The customer did not answer within ${ANSWER_DAYS} days.`, `The customer did not answer within ${ANSWER_DAYS} days, so nothing is refunded. You can ask again.`, 'partner.return_lapsed', now);
    ended++;
  });
  return ended;
}

interface ReturnRow { status: string; cost: number; reason: string; in_time: boolean | null; customer_asked_at: Date | null; customer_agreed_at: Date | null }
async function lockReturn(tx: Tx, returnId: string): Promise<{ o: LockedOrder; r: ReturnRow }> {
  const [w] = await tx<{ order_id: string }[]>`SELECT order_id FROM partner_returns WHERE id = ${returnId}`;
  if (!w) throw notFound('Return');
  const o = await lockOrder(tx, w.order_id);
  const [r] = await tx<ReturnRow[]>`SELECT status, cost, reason, in_time, customer_asked_at, customer_agreed_at FROM partner_returns WHERE id = ${returnId} FOR UPDATE`;
  return { o, r: r! };
}
async function finish(tx: Tx, config: Config, actor: Actor, o: LockedOrder, returnId: string, s: Split, note: string | null, now: Date): Promise<void> {
  await tx`UPDATE partner_returns SET status = 'done', refund = ${s.refund}, off = ${s.off}, credit = ${s.credit}, cost = ${s.cost}, decided_by = ${actor.label}, decided_at = ${now}, note = ${note} WHERE id = ${returnId}`;
  await settle(tx, config, actor, o, returnId, s, now);
  await audit(tx, actor, { action: 'partner.return_approved', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, returnId, note, ...s } });
}
async function decline(tx: Tx, config: Config, actor: Actor, o: LockedOrder, returnId: string, note: string, text: string, action: string, now: Date): Promise<void> {
  await tx`UPDATE partner_returns SET status = 'declined', decided_by = ${actor.label}, decided_at = ${now}, note = ${note} WHERE id = ${returnId}`;
  await tell(tx, config, o, returnId, 'declined', text, 'The licence has not changed.', null);
  await tellManaging(tx, config, o, returnId, 'declined', 'The return was not accepted. The licence has not changed.', await endingIds(tx, o));
  await audit(tx, actor, { action, resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, returnId, note } });
}

/** Whether the customer must agree: it moved these licences, or stopped working with the seller. Call it with the licences locked. */
async function needsCustomer(tx: Tx, config: Config, o: LockedOrder): Promise<boolean> {
  const [x] = await tx<{ moved: boolean; open: boolean }[]>`SELECT ${movedAway(tx)} AS moved, c.status = 'active' AS open FROM partner_orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ${o.id}`;
  if (!x!.open) throw conflict(`This customer's account is closed, so it cannot be asked. Contact ${config.supportEmail} about this order.`);
  return x!.moved || !(await stillWorksTogether(tx, o));
}
/** The licences that a return of this purchase ends: the ones it paid for, and any that later replaced them. */
const ending = (db: Db, purchase: ReturnType<Db>) => db`
  WITH RECURSIVE chain AS (
    SELECT e.id, l.id AS license_id, e.status, e.customer_id FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id WHERE pl.purchase_id = ${purchase}
    UNION SELECT e.id, l.id, e.status, e.customer_id FROM chain c JOIN entitlements e ON e.replaces_license_id = c.license_id JOIN licenses l ON l.entitlement_id = e.id)
  SELECT license_id, customer_id FROM chain WHERE status <> 'revoked'`;
const endingIds = async (tx: Tx, o: LockedOrder) => (await tx<{ license_id: string }[]>`SELECT license_id FROM (${ending(tx, tx`${o.purchase_id}`)}) x ORDER BY license_id`).map((l) => l.license_id);
const licencesOf = async (tx: Tx, o: LockedOrder) => (await tx<{ id: string }[]>`SELECT l.id FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id WHERE pl.purchase_id = ${o.purchase_id} ORDER BY l.id`).map((l) => l.id);

async function askCustomer(tx: Tx, config: Config, actor: Actor, o: LockedOrder, returnId: string, reason: string, now: Date): Promise<void> {
  await audit(tx, actor, { action: 'partner.return_customer_asked', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, returnId, customerId: o.customer_id } });
  const ids = await endingIds(tx, o);
  await emailManagers(tx, config, o.customer_id, `return_approval:${returnId}`, 'return_approval', { partnerName: await nameOf(tx, o.partner_id), organisationName: await nameOf(tx, o.customer_id), productSummary: o.snapshot.offer.name, reason,
    licenceIds: ids.join(', '), answerBy: longDate(new Date(now.getTime() + ANSWER_DAYS * 86_400_000)), accessUrl: new URL('/portal/access', config.publicBaseUrl).href });
  await tellManaging(tx, config, o, returnId, 'asked', 'Its seller asked to return it. The customer decides. Until then the licence works as before.', ids);
}
/** The partners that look after these licences now, when that is no longer the seller. They never learn who sold it, or for how much. */
async function tellManaging(tx: Tx, config: Config, o: LockedOrder, returnId: string, result: string, outcome: string, licenceIds: string[]): Promise<void> {
  const who = await tx<{ id: string; licences: string }[]>`
    SELECT x.id, string_agg(DISTINCT l.id, ', ' ORDER BY l.id) AS licences FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id CROSS JOIN LATERAL (VALUES (e.support_by), (e.renewal_by)) x(id)
    WHERE l.id IN (SELECT jsonb_array_elements_text(${tx.json(licenceIds)}::jsonb)) AND x.id IS NOT NULL AND x.id <> ${o.partner_id} GROUP BY x.id`;
  for (const w of who) await emailManagers(tx, config, w.id, `return_moved:${returnId}:${result}:${w.id}`, 'return_of_moved_licence', { organisationName: await nameOf(tx, o.customer_id), productSummary: o.snapshot.offer.name, result, outcome, licenceIds: w.licences });
}

async function assertReturnable(tx: Tx, config: Config, o: LockedOrder, now: Date): Promise<void> {
  const [p] = await tx<{ status: string }[]>`SELECT status FROM purchases WHERE id = ${o.purchase_id} FOR UPDATE`;
  if (o.status !== 'delivered' || p?.status !== 'completed') throw conflict(`This order cannot be returned. Questions: ${config.supportEmail}`);
  // Nobody may replace or hand over these licences until the return is settled.
  await lockReplacementChains(tx, await licencesOf(tx, o));
  // The next term is a sale of its own, whoever sold it.
  if ((await tx`SELECT 1 FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id WHERE pl.purchase_id = ${o.purchase_id} AND e.expires_at <= ${now}`).length) throw conflict('This licence term has ended, so it can no longer be returned.');
}

/** End the licences and settle the money, all or nothing. Only the card refund itself happens afterwards. */
async function settle(tx: Tx, config: Config, actor: Actor, o: LockedOrder, returnId: string, s: Split, now: Date): Promise<void> {
  await tx`UPDATE purchases SET status = 'refunded', amount_refunded = ${s.refund + s.off + s.credit} WHERE id = ${o.purchase_id}`;
  if (s.off) await addEntry(tx, actor, o, { kind: 'returned', amount: s.off, reference: `Return ${returnId}` });
  if (s.credit) await addEntry(tx, actor, o, { kind: 'credit_added', amount: s.credit, reference: `Return ${returnId}` });
  if (s.refund) await enqueueJob(tx, 'partner.refund_card', `partner.refund_card:${returnId}`, { returnId });
  // Includes a licence that later replaced one of these.
  const licences = await tx<{ license_id: string; email: string }[]>`
    SELECT x.license_id, c.billing_email AS email FROM (${ending(tx, tx`${o.purchase_id}`)}) x JOIN customers c ON c.id = x.customer_id ORDER BY x.license_id`;
  for (const l of licences) {
    const r = await revokeInTx(tx, actor, l.license_id, { reason: 'returned by the reseller', source: 'partner_return', sourceRef: returnId });
    if (r.changed) await enqueueEmail(tx, config, { businessKey: `revoked:${l.license_id}:${returnId}`, templateKey: 'entitlement_revoked', category: 'security', to: l.email, vars: { licenseId: l.license_id, reason: `returned by ${await nameOf(tx, o.partner_id)}` } });
  }
  const back = s.refund + s.off + s.credit;
  const note = back ? await issueRefundRecord(tx, config, { purchaseId: o.purchase_id, stripeInvoiceId: null, partnerOrderId: o.id, chargeId: returnId, refundedTotal: back, now, lineText: 'Returned', settlement: 'See your order for how this was settled.' }) : null;
  await tell(tx, config, o, returnId, 'accepted', outcomeText(s, o.currency), `This ends licence ${licences.map((l) => l.license_id).join(', ')}. Make sure it is removed from your customer's computers and servers.`, note?.id ?? null);
  await tellManaging(tx, config, o, returnId, 'accepted', 'The customer agreed to its return, so this licence has ended.', licences.map((l) => l.license_id));
}

async function tell(tx: Tx, config: Config, o: LockedOrder, returnId: string, result: string, outcome: string, licenceText: string, invoiceId: string | null): Promise<void> {
  await enqueueEmail(tx, config, { businessKey: `partner_return:${returnId}`, templateKey: 'partner_return', to: await billingEmail(tx, o.partner_id), invoiceId, vars: {
    productSummary: o.snapshot.offer.name, organisationName: o.organisation_name, result, outcome, licenceText, reference: o.reference ?? 'none', orderUrl: orderUrl(config, o) } });
}

export interface ReturnedOrder { id: string; partner_id: string; currency: string; livemode: boolean; total: number; credit: number; returned: boolean; refund: number; given: number }
/** The reseller's order behind a payment, with its partner locked first, as every change to an account does. */
export async function lockPaidOrder(tx: Tx, purchaseId: string | null): Promise<ReturnedOrder | null> {
  if (!purchaseId) return null;
  const [w] = await tx<{ id: string; partner_id: string }[]>`SELECT id, partner_id FROM partner_orders WHERE purchase_id = ${purchaseId}`;
  if (!w) return null;
  await tx`SELECT 1 FROM partners WHERE customer_id = ${w.partner_id} FOR UPDATE`;
  // given: the credit that came from the card payment, not credit that the order itself had used.
  const [o] = await tx<ReturnedOrder[]>`
    SELECT o.id, o.partner_id, o.currency, o.livemode, o.total, o.credit, r.id IS NOT NULL AS returned, coalesce(r.refund, 0)::bigint AS refund, greatest(coalesce(r.credit, 0) - o.credit, 0)::bigint AS given
    FROM partner_orders o LEFT JOIN partner_returns r ON r.order_id = o.id AND r.status = 'done' WHERE o.id = ${w.id}`;
  return o!;
}

/** The card got money back after a return had already given credit for it. Take that much credit back, once, and tell staff. */
export async function takeBackCredit(tx: Tx, config: Config, actor: Actor, o: ReturnedOrder, /** What this refund or dispute returned in total. */ extra: number, why: string): Promise<string> {
  const [t] = await tx<{ taken: number; same: number }[]>`SELECT coalesce(sum(amount), 0)::bigint AS taken, coalesce(sum(amount) FILTER (WHERE reference = ${why}), 0)::bigint AS same FROM partner_entries WHERE order_id = ${o.id} AND kind = 'credit_taken'`;
  // Each refund or dispute counts once, and together they never take more than was given.
  const take = Math.max(0, Math.min(extra - t!.same, o.given - t!.taken));
  if (take > 0) {
    await addEntry(tx, actor, o, { kind: 'credit_taken', amount: take, reference: why });
    await audit(tx, actor, { action: 'partner.credit_taken', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, amount: take, currency: o.currency, why } });
  }
  await raiseAlert(tx, config, actor, { kind: 'refund_after_return', subjectType: 'partner_order', subjectId: o.id, livemode: o.livemode, summary: 'Money went back to a card after a reseller return',
    action: `${why}: order ${o.id} had already been returned, and the card payment was then refunded or reversed too. ${money(t!.taken + take, o.currency)} of account credit was taken back. Check the partner's page (${o.partner_id}), and settle any difference with them.` });
  return `${money(take, o.currency)} of credit taken back`;
}

/** Background job: send the money back to the card. Safe to repeat. */
export async function refundCard(sql: Sql, stripe: StripeClient, returnId: string): Promise<void> {
  const [r] = await sql<{ order_id: string; refund: number; pi: string | null; livemode: boolean; refunded_at: Date | null }[]>`
    SELECT r.order_id, r.refund, p.stripe_payment_intent_id AS pi, o.livemode, r.refunded_at FROM partner_returns r JOIN partner_orders o ON o.id = r.order_id JOIN purchases p ON p.id = o.purchase_id WHERE r.id = ${returnId} AND r.status = 'done'`;
  if (!r || r.refunded_at || !r.refund) return;
  if (!r.pi || r.livemode !== stripe.livemode) throw new Error(`return ${returnId} cannot be refunded with this Stripe key`);
  try {
    await stripe.request('POST', '/v1/refunds', { payment_intent: r.pi, amount: r.refund, metadata: { repass_return_id: returnId } }, `repass-return-${returnId}`);
  } catch (e) {
    if (!(e instanceof StripeError) || e.code !== 'charge_already_refunded') throw e;
  }
  await sql.begin(async (tx) => {
    if ((await tx`UPDATE partner_returns SET refunded_at = now() WHERE id = ${returnId} AND refunded_at IS NULL RETURNING id`).length)
      await audit(tx, systemActor(), { action: 'partner.card_refunded', resourceType: 'partner_order', resourceId: r.order_id, detail: { returnId, amount: r.refund } });
  });
}

export interface StaffReturn { id: string; order_id: string; organisation_name: string; product: string; currency: string; status: string; reason: string; refund: number; off: number; credit: number; cost: number; requested_by: string; requested_at: Date; customer_agreed_at: Date | null }
export const waitingReturns = async (db: Db, partnerId: string): Promise<StaffReturn[]> => [...await db<StaffReturn[]>`
  SELECT r.id, r.order_id, o.organisation_name, o.snapshot->'offer'->>'name' AS product, o.currency, r.status, r.reason, r.refund, r.off, r.credit, r.cost, r.requested_by, r.requested_at, r.customer_agreed_at
  FROM partner_returns r JOIN partner_orders o ON o.id = r.order_id WHERE r.partner_id = ${partnerId} AND r.status IN ('requested', 'customer') ORDER BY r.requested_at`];

export interface ReturnToAnswer { id: string; partner_name: string; product: string; reason: string; asked_at: Date; licence_ids: string[] }
/** Returns this customer must answer. Never with a price: that is between the seller and us. The caller checked who asks. */
export const returnsToAnswer = async (db: Db, customerId: string, now = new Date()): Promise<ReturnToAnswer[]> => [...await db<ReturnToAnswer[]>`
  SELECT r.id, coalesce(c.organisation_name, c.display_name) AS partner_name, o.snapshot->'offer'->>'name' AS product, r.reason, r.customer_asked_at AS asked_at,
    (SELECT coalesce(jsonb_agg(x.license_id ORDER BY x.license_id), '[]') FROM (${ending(db, db`o.purchase_id`)}) x) AS licence_ids
  FROM partner_returns r JOIN partner_orders o ON o.id = r.order_id JOIN customers c ON c.id = r.partner_id
  WHERE o.customer_id = ${customerId} AND r.status = 'customer' AND r.customer_asked_at >= ${new Date(now.getTime() - ANSWER_DAYS * 86_400_000)} ORDER BY r.customer_asked_at`];
