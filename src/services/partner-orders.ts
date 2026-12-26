// Orders a reseller places for its customer. The reseller pays its own price and gets the invoice.
// The customer is the licensee, gets the licence, and is never told what the reseller paid.

import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db, Sql, Tx } from '../db/client.ts';
import { computeEffectivePolicy, EffectivePolicySchema, validatePolicy } from '../domain/policy.ts';
import { StripeError, type StripeClient } from '../integrations/stripe.ts';
import { AppError, conflict, invalid, notFound } from '../lib/errors.ts';
import { longDate } from '../lib/dates.ts';
import { newId } from '../lib/ids.ts';
import { money } from '../lib/money.ts';
import { BILLING } from './access.ts';
import { requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { loadPolicyRows, resolvePurchasable } from './catalogue.ts';
import { startStripeSession, type CheckoutSnapshot } from './checkout.ts';
import { enqueueEmail } from './email.ts';
import { emailManagers } from './grants.ts';
import { buyerFor, invoiceNumber, issueInvoice, issueRefundRecord, sellerFor, type InvoiceAddress } from './invoices.ts';
import { assertIssuable, createEntitlement, loadLicenseContext, protocolOf, signLicense } from './licensing.ts';
import { rateForOffer, wholesale } from './partner-rates.ts';
import { usableSigningKeyIds } from './signing-keys.ts';
import { openPartnerWorkspace } from './workspaces.ts';

export const OrderInput = z.object({
  customerId: z.string().min(1), sku: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), quantity: z.coerce.number().int().min(1).max(10000).default(1),
  reference: z.string().trim().max(100).optional().transform((v) => v || null),
  /** The price for one that the person saw. If it changed meanwhile, they must look again. */
  unitAmount: z.coerce.number().int().min(0),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
  /** Card now, or an invoice when the reseller has payment terms. */
  payment: z.enum(['card', 'terms']).default('card'),
}).strict();

export interface OrderRow {
  id: string; partner_id: string; customer_id: string; organisation_name: string; placed_by: string; idempotency_key: string; reference: string | null; offer_id: string; price_version_id: string; quantity: number; currency: string;
  list_unit_amount: number; rate_bps: number; unit_amount: number; subtotal: number; tax: number; total: number; snapshot: CheckoutSnapshot; livemode: boolean;
  status: 'awaiting_payment' | 'delivered' | 'cancelled'; checkout_id: string | null; purchase_id: string | null; created_at: Date; delivered_at: Date | null;
  payment: 'card' | 'terms'; terms_days: number | null; on_account: boolean; due_at: Date | null;
  /** Its payment page closed unpaid, so its credit was given back and may be spent already. */
  credit_released_at: Date | null;
  /** Account credit used, out of the total. */
  credit: number;
}
export type LockedOrder = OrderRow & { owed: number };

/** Stripe refuses very small charges, so when credit covers most of a card order, this much stays on the card. */
const CARD_MINIMUM = 1000;

export const nameOf = async (db: Db, id: string) => (await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${id}`)[0]!.name;

/** Place an order and return where to pay for it, if it is paid by card. Sending the same key again returns the same order. */
export async function placeOrder(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, partnerId: string, raw: unknown, now = new Date()): Promise<{ orderId: string; payUrl: string | null }> {
  const partner = await openPartnerWorkspace(sql, config, actor, partnerId, BILLING);
  if (partner.kind !== 'reseller') throw new AppError('forbidden', 'Only resellers place orders. Your customers buy from us directly.');
  const input = OrderInput.parse(raw);
  if (input.payment === 'card' && config.stripeProblem) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
  if (!config.purchasesOpenTo(actor.label)) throw new AppError('precondition_failed', `Ordering is not open yet. Contact ${config.supportEmail}.`);
  const [customer] = await sql<{ kind: string; display_name: string; organisation_name: string | null }[]>`
    SELECT c.kind, c.display_name, c.organisation_name FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active'
    WHERE r.partner_id = ${partnerId} AND r.customer_id = ${input.customerId} AND r.status = 'active'`;
  if (!customer) throw notFound('Customer');

  let [order] = await sql<OrderRow[]>`SELECT * FROM partner_orders WHERE partner_id = ${partnerId} AND idempotency_key = ${input.idempotencyKey}`;
  if (!order) {
    const [p] = await sql<{ currency: string }[]>`SELECT currency FROM partners WHERE customer_id = ${partnerId}`;
    const { offer, price, components } = await resolvePurchasable(sql, input.sku, p!.currency, now);
    if (offer.visibility !== 'public' || offer.billing !== 'one_time') throw invalid('Resellers can order one-time licences only');
    // Stripe works this tax out from the payer's address, so the total could not be shown or invoiced beforehand.
    if (offer.automatic_tax) throw new AppError('precondition_failed', `${offer.name} cannot be ordered here. Contact ${config.supportEmail}.`);
    if (offer.customer_kind !== 'any' && offer.customer_kind !== customer.kind) throw invalid(`This licence is only for ${offer.customer_kind} customers`);
    if (input.quantity < offer.min_quantity || input.quantity > offer.max_quantity) throw invalid(`Quantity must be between ${offer.min_quantity} and ${offer.max_quantity}`);
    const rate = await rateForOffer(sql, partner, offer.id);
    if (rate === null || price.unit_amount <= 0) throw notFound('Offer');
    const unitAmount = wholesale(price.unit_amount, rate);
    if (unitAmount !== input.unitAmount) throw conflict('The price changed while you were ordering. Check the new price and try again.');
    const licensee = customer.organisation_name ?? customer.display_name;
    const policies: CheckoutSnapshot['components'] = [];
    for (const c of components) {
      if (!(await usableSigningKeyIds(sql, c.policy.major.id, protocolOf(c.policy))).length) throw new AppError('precondition_failed', `${c.policy.product.name} is temporarily unavailable. Please try again later.`);
      const [comp] = await sql<{ edition_policy_id: string }[]>`SELECT edition_policy_id FROM offer_entitlement_components WHERE id = ${c.componentId}`;
      const policy = computeEffectivePolicy(await loadPolicyRows(sql, comp!.edition_policy_id, c.componentId), input.quantity);
      const problems = validatePolicy(policy);
      if (problems.length) throw new AppError('protocol_incompatible', problems.map((x) => x.message).join('; '));
      assertIssuable(policy, customer, licensee, now);
      policies.push({ componentId: c.componentId, policy });
    }
    const id = newId('por');
    const subtotal = unitAmount * input.quantity;
    const tax = price.tax_rate_bps ? Math.round((subtotal * price.tax_rate_bps) / 10_000) : 0;
    const snapshot: CheckoutSnapshot = {
      version: 1, partnerOrder: { id },
      offer: { id: offer.id, sku: offer.sku, name: offer.name, kind: offer.kind, billing: offer.billing },
      price: { id: price.id, currency: price.currency, unitAmount, recurringInterval: null, recurringIntervalCount: null, taxBehavior: price.tax_behavior, taxRateBps: price.tax_rate_bps, taxLabel: price.tax_label },
      quantity: input.quantity, organisationName: licensee, components: policies,
    };
    const total = subtotal + tax;
    await sql.begin(async (tx) => {
      // Decided again under a lock, so nobody orders while being suspended or after the customer left. It also
      // makes orders of one reseller wait for each other, so two at once cannot both use the last of its limit.
      const [terms] = await tx<{ terms_days: number; credit_limit: number | null }[]>`SELECT terms_days, credit_limit FROM partners WHERE customer_id = ${partnerId} AND status = 'approved' AND kind = 'reseller' AND currency = ${price.currency} FOR UPDATE`;
      const [rel] = await tx`SELECT 1 FROM partner_relationships WHERE partner_id = ${partnerId} AND customer_id = ${input.customerId} AND status = 'active' FOR SHARE`;
      if (!terms || !rel) throw conflict('You can no longer order for this customer');
      const byInvoice = input.payment === 'terms';
      if (byInvoice && !terms.terms_days) throw conflict('Your account pays with each order. Choose card.');
      const onAccount = byInvoice && terms.credit_limit !== null;
      const dueAt = byInvoice ? new Date(now.getTime() + terms.terms_days * 86_400_000) : null;
      let credit = Math.max(0, Math.min(total, await creditBalance(tx, partnerId, stripe.livemode, price.currency)));
      if (!byInvoice && credit < total && total - credit < CARD_MINIMUM) credit = Math.max(0, total - CARD_MINIMUM);
      const due = total - credit;
      const [made] = await tx<OrderRow[]>`
        INSERT INTO partner_orders (id, partner_id, customer_id, organisation_name, placed_by, idempotency_key, reference, offer_id, price_version_id, quantity, currency, list_unit_amount, rate_bps, unit_amount, subtotal, tax, total, snapshot, livemode, payment, terms_days, on_account, due_at, credit)
        VALUES (${id}, ${partnerId}, ${input.customerId}, ${licensee}, ${actor.id}, ${input.idempotencyKey}, ${input.reference}, ${offer.id}, ${price.id}, ${input.quantity}, ${price.currency}, ${price.unit_amount}, ${rate}, ${unitAmount},
                ${subtotal}, ${tax}, ${total}, ${tx.json(snapshot as never)}, ${stripe.livemode}, ${input.payment}, ${byInvoice ? terms.terms_days : null}, ${onAccount}, ${dueAt}, ${credit}) ON CONFLICT (partner_id, idempotency_key) DO NOTHING RETURNING *`;
      if (!made) return; // the same form, sent twice at once
      if (credit) await audit(tx, actor, { action: 'partner.credit_reserved', resourceType: 'partner_order', resourceId: id, detail: { partnerId, amount: credit, currency: price.currency } });
      await audit(tx, actor, { action: 'partner.order_placed', resourceType: 'partner_order', resourceId: id, detail: { partnerId, customerId: input.customerId, sku: offer.sku, quantity: input.quantity, rateBps: rate, total, currency: price.currency, payment: input.payment, onAccount, credit } });
      if (byInvoice) {
        const o = await owing(tx, partnerId, stripe.livemode, now);
        if (o.overdue > 0) throw conflict(`You have an overdue invoice of ${money(o.overdue, price.currency)}. Pay it first, or pay for this order by card.`);
        if (onAccount && o.owed > terms.credit_limit!) throw conflict(`This order would bring what you owe to ${money(o.owed, price.currency)}. Your limit is ${money(terms.credit_limit!, price.currency)}. Pay an invoice first, or pay for this order by card.`);
        const sent = onAccount || !due ? await issueLicences(tx, config, actor, made, { source: 'partner_terms' }, now) : null;
        const invoice = await invoiceOrder(tx, config, made, { licenceIds: sent?.licenceIds ?? [], address: null, now });
        if (sent) await tellDelivered(tx, config, made, sent.licenceIds, invoice, due ? `Invoice ${invoice.no} is attached (PDF). It is due on ${longDate(dueAt!)}.` : PAID_BY_CREDIT(invoice.no));
        else await enqueueEmail(tx, config, { businessKey: `partner_invoice:${id}`, templateKey: 'partner_invoice', to: await billingEmail(tx, partnerId), invoiceId: invoice.id, vars: {
          organisationName: licensee, productSummary: offer.name, invoiceNumber: invoice.no, amount: money(due, price.currency), dueDate: longDate(dueAt!), reference: input.reference ?? 'none',
          nextStep: 'We issue the licence when your payment arrives.', orderUrl: orderUrl(config, made) } });
        return;
      }
      if (!due) {
        const sent = await issueLicences(tx, config, actor, made, { source: 'partner_terms' }, now);
        const invoice = await invoiceOrder(tx, config, made, { licenceIds: sent.licenceIds, purchaseId: sent.purchaseId, address: null, reference: 'account credit', now });
        return tellDelivered(tx, config, made, sent.licenceIds, invoice, PAID_BY_CREDIT(invoice.no));
      }
      // With credit, the card pays one plain amount. The tax is worked out on the whole order, on our invoice.
      const pay = credit ? { quantity: 1, unit: due, subtotal: due, snapshot: { ...snapshot, quantity: 1, price: { ...snapshot.price, unitAmount: due, taxRateBps: null, taxLabel: null } } } : { quantity: input.quantity, unit: unitAmount, subtotal, snapshot };
      const checkoutId = newId('chk');
      await tx`
        INSERT INTO checkouts (id, idempotency_key, customer_id, portal_user_id, email, offer_id, price_version_id, quantity, currency, unit_amount, expected_subtotal, mode, snapshot, status, expires_at, livemode)
        VALUES (${checkoutId}, ${id}, ${partnerId}, ${actor.id}, ${actor.label}, ${offer.id}, ${price.id}, ${pay.quantity}, ${price.currency}, ${pay.unit}, ${pay.subtotal}, 'payment', ${tx.json(pay.snapshot as never)}, 'creating',
                ${new Date(now.getTime() + 23 * 3600_000)}, ${stripe.livemode})`;
      await tx`UPDATE partner_orders SET checkout_id = ${checkoutId} WHERE id = ${id}`;
    });
    [order] = await sql<OrderRow[]>`SELECT * FROM partner_orders WHERE partner_id = ${partnerId} AND idempotency_key = ${input.idempotencyKey}`;
  }
  if (order!.customer_id !== input.customerId || order!.snapshot.offer.sku !== input.sku || order!.quantity !== input.quantity || order!.payment !== input.payment) throw conflict('This order was already placed with different details');
  if (order!.livemode !== stripe.livemode) throw conflict('This order is no longer valid. Please start a new one.');
  if (!order!.checkout_id) return { orderId: order!.id, payUrl: null };
  const [chk] = await sql<{ status: string; stripe_checkout_url: string | null; stripe_checkout_session_id: string | null }[]>`SELECT status, stripe_checkout_url, stripe_checkout_session_id FROM checkouts WHERE id = ${order!.checkout_id}`;
  if (chk!.stripe_checkout_session_id || order!.status !== 'awaiting_payment') return { orderId: order!.id, payUrl: chk!.status === 'open' ? chk!.stripe_checkout_url : null };
  const v = await startStripeSession(sql, config, stripe, actor, order!.checkout_id!, now);
  return { orderId: order!.id, payUrl: v.url };
}

/** Withdraw an order that is not paid yet. */
export async function cancelOrder(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, partnerId: string, orderId: string): Promise<void> {
  await openPartnerWorkspace(sql, config, actor, partnerId, BILLING);
  const [o] = await sql<{ status: string; payment: string; checkout_id: string | null; session: string | null; state: string | null }[]>`
    SELECT o.status, o.payment, o.checkout_id, k.stripe_checkout_session_id AS session, k.status AS state FROM partner_orders o LEFT JOIN checkouts k ON k.id = o.checkout_id WHERE o.id = ${orderId} AND o.partner_id = ${partnerId}`;
  if (!o) throw notFound('Order');
  if (!o.checkout_id && o.payment === 'terms') return sql.begin((tx) => cancelInvoiced(tx, config, actor, orderId));
  if (o.status !== 'awaiting_payment' || o.state === 'awaiting_payment' || o.state === 'needs_review') throw conflict('This order can no longer be cancelled');
  if (o.session && o.state === 'open') {
    try {
      await stripe.request('POST', `/v1/checkout/sessions/${o.session}/expire`, {}, `repass-expire-${o.checkout_id}`);
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      if (e.retryable) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
      throw conflict('This order was already paid, or its payment page has closed. Reload the page in a minute.');
    }
  }
  await sql.begin(async (tx) => {
    // The checkout first, as when a payment is delivered.
    const [k] = await tx<{ session: string | null; status: string }[]>`SELECT stripe_checkout_session_id AS session, status FROM checkouts WHERE id = ${o.checkout_id} FOR UPDATE`;
    if (k!.session !== o.session) throw conflict('The payment page for this order was just opened. Reload the page, then cancel again.');
    if (!['creating', 'open', 'failed', 'expired'].includes(k!.status)) throw conflict('This order can no longer be cancelled');
    await tx`UPDATE checkouts SET status = 'expired' WHERE id = ${o.checkout_id}`;
    const r = await tx`UPDATE partner_orders SET status = 'cancelled' WHERE id = ${orderId} AND status = 'awaiting_payment' RETURNING id`;
    if (!r.length) throw conflict('This order can no longer be cancelled');
    await audit(tx, actor, { action: 'partner.order_cancelled', resourceType: 'partner_order', resourceId: orderId, detail: { partnerId } });
  });
}

/** Withdraw an invoiced order that has no licence and no payment yet. The caller decided who may. */
export async function cancelInvoiced(tx: Tx, config: Config, actor: Actor, orderId: string): Promise<void> {
  const o = await lockInvoiced(tx, orderId);
  if (o.status !== 'awaiting_payment') throw conflict('This order can no longer be cancelled');
  if (o.owed !== o.total - o.credit) throw conflict('A payment is recorded for this order. Contact us to cancel it.');
  await tx`UPDATE partner_orders SET status = 'cancelled' WHERE id = ${o.id}`;
  await addEntry(tx, actor, o, { kind: 'cancelled', amount: o.owed, reference: 'Order cancelled' });
  await issueRefundRecord(tx, config, { purchaseId: null, stripeInvoiceId: null, partnerOrderId: o.id, chargeId: o.id, refundedTotal: o.total, now: new Date(), lineText: 'Cancelled order', settlement: 'This invoice is cancelled. Nothing is owed on it.' });
  await audit(tx, actor, { action: 'partner.order_cancelled', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id } });
}

/** An order and what is still owed on it. The partner is locked first, always in that order. */
export async function lockOrder(tx: Tx, orderId: string): Promise<LockedOrder> {
  const [w] = await tx<{ partner_id: string }[]>`SELECT partner_id FROM partner_orders WHERE id = ${orderId}`;
  if (!w) throw notFound('Order');
  await tx`SELECT 1 FROM partners WHERE customer_id = ${w.partner_id} FOR UPDATE`;
  const [o] = await tx<OrderRow[]>`SELECT * FROM partner_orders WHERE id = ${orderId} FOR UPDATE`;
  const [b] = await tx<{ owed: number }[]>`SELECT owed FROM partner_order_balances WHERE order_id = ${orderId}`;
  return { ...o!, owed: b?.owed ?? 0 };
}
export async function lockInvoiced(tx: Tx, orderId: string): Promise<LockedOrder> {
  const o = await lockOrder(tx, orderId);
  if (o.payment !== 'terms') throw notFound('Order');
  return o;
}
const PAID_BY_CREDIT = (no: string) => `Invoice ${no} is attached (PDF). Your account credit covered it.`;
/** The credit a reseller can spend. Credit from test orders is never spent on live ones. */
export async function creditBalance(db: Db, partnerId: string, livemode: boolean, currency: string): Promise<number> {
  return (await db<{ balance: number }[]>`SELECT balance FROM partner_credit WHERE partner_id = ${partnerId} AND livemode = ${livemode} AND currency = ${currency}`)[0]?.balance ?? 0;
}
export async function addEntry(tx: Tx, actor: Actor, o: { id: string | null; partner_id: string; currency: string; livemode: boolean }, e: { kind: 'payment' | 'correction' | 'cancelled' | 'returned' | 'credit_added' | 'credit_taken' | 'credit_paid' | 'credit_unpaid'; amount: number; reference: string; corrects?: string }): Promise<string> {
  const id = newId('ple');
  await tx`INSERT INTO partner_entries (id, partner_id, order_id, kind, currency, amount, reference, corrects, livemode, created_by) VALUES (${id}, ${o.partner_id}, ${o.id}, ${e.kind}, ${o.currency}, ${e.amount}, ${e.reference}, ${e.corrects ?? null}, ${o.livemode}, ${actor.label})`;
  return id;
}
/** What a reseller owes on its invoices, and how much of it is late. Test orders never count against live ones. */
export async function owing(db: Db, partnerId: string, livemode: boolean, now = new Date()): Promise<{ owed: number; overdue: number }> {
  const [r] = await db<{ owed: number; overdue: number }[]>`SELECT coalesce(sum(owed), 0)::bigint AS owed, coalesce(sum(owed) FILTER (WHERE due_at < ${now}), 0)::bigint AS overdue FROM partner_order_balances WHERE partner_id = ${partnerId} AND livemode = ${livemode}`;
  return { owed: Number(r!.owed), overdue: Number(r!.overdue) };
}

export interface CardPayment { checkoutId: string; paymentIntentId: string | null; reference: string; total: number | null; tax: number; address: InvoiceAddress | null;
  /** Staff received this order's released credit in another way: the reference of that payment. */
  collected?: string }

/** Why a late payment is held although it matches its order. Staff can complete only these. */
export const LATE_PAYMENT = ['its account credit was already released', 'the partner order is cancelled'];

/** The reseller paid by card. Returns why it cannot be delivered, or null once it is. The caller holds the checkout lock. */
export async function deliverPaidOrder(tx: Tx, config: Config, actor: Actor, orderId: string, pay: CardPayment, now: Date): Promise<string | null> {
  // The partner first, as everywhere else.
  await tx`SELECT 1 FROM partners WHERE customer_id = (SELECT partner_id FROM partner_orders WHERE id = ${orderId}) FOR UPDATE`;
  const [o] = await tx<OrderRow[]>`SELECT * FROM partner_orders WHERE id = ${orderId} FOR UPDATE`;
  if (!o || o.checkout_id !== pay.checkoutId) return 'the partner order does not match this payment';
  const late = !!o.credit_released_at && !!pay.collected;
  if (o.status !== 'awaiting_payment' && !(late && o.status === 'cancelled')) return `the partner order is ${o.status}`;
  const due = o.total - o.credit, tax = o.credit ? 0 : o.tax;
  if (pay.total !== due || pay.tax !== tax) return `paid ${pay.total} with tax ${pay.tax}, expected ${due} with tax ${tax}`;
  if (o.credit_released_at && !late) return 'its account credit was already released';
  // Suspending a partner stops new orders, not one that is already paid. A customer who left gets nothing new.
  if (!(await stillWorksTogether(tx, o))) return 'the customer no longer works with this partner';
  if (late) {
    const entryId = await addEntry(tx, actor, o, { kind: 'payment', amount: o.credit, reference: pay.collected! });
    await audit(tx, actor, { action: 'partner.held_collected', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, entryId, collected: o.credit, card: due, total: o.total, currency: o.currency } });
  }
  const sent = await issueLicences(tx, config, actor, o, { source: 'stripe_checkout', checkoutId: pay.checkoutId, paymentIntentId: pay.paymentIntentId }, now);
  // Nothing on this invoice came from account credit when the credit was collected in another way.
  const invoice = await invoiceOrder(tx, config, late ? { ...o, credit: 0 } : o, { licenceIds: sent.licenceIds, purchaseId: sent.purchaseId, address: pay.address, reference: late ? `${pay.reference}, ${pay.collected}` : pay.reference, now });
  await tellDelivered(tx, config, o, sent.licenceIds, invoice, `Invoice ${invoice.no} is attached (PDF).`);
  return null;
}
export const stillWorksTogether = async (tx: Tx, o: { partner_id: string; customer_id: string }) =>
  (await tx`SELECT 1 FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active' WHERE r.partner_id = ${o.partner_id} AND r.customer_id = ${o.customer_id} AND r.status = 'active' FOR SHARE`).length > 0;

/** Record the purchase and issue the licences to the customer. */
export async function issueLicences(tx: Tx, config: Config, actor: Actor, o: OrderRow, how: { source: 'stripe_checkout' | 'partner_terms'; checkoutId?: string; paymentIntentId?: string | null }, now: Date): Promise<{ purchaseId: string; licenceIds: string[] }> {
  const purchaseId = newId('pur'), lineId = newId('pul');
  await tx`INSERT INTO purchases (id, customer_id, checkout_id, source, stripe_payment_intent_id, currency, amount_subtotal, amount_tax, amount_total)
           VALUES (${purchaseId}, ${o.partner_id}, ${how.checkoutId ?? null}, ${how.source}, ${how.paymentIntentId ?? null}, ${o.currency}, ${o.subtotal}, ${o.tax}, ${o.total})`;
  await tx`INSERT INTO purchase_lines (id, purchase_id, position, offer_id, price_version_id, quantity, currency, unit_amount, snapshot)
           VALUES (${lineId}, ${purchaseId}, 0, ${o.offer_id}, ${o.price_version_id}, ${o.quantity}, ${o.currency}, ${o.unit_amount}, ${tx.json(o.snapshot as never)})`;
  const licenceIds: string[] = [];
  for (const c of o.snapshot.components) {
    const ent = await createEntitlement(tx, config, actor, {
      customerId: o.customer_id, policy: EffectivePolicySchema.parse(c.policy), startsAt: now, periodEnd: null, purchaseLineId: lineId, componentId: c.componentId,
      organisationName: o.organisation_name, suppliedBy: o.partner_id, snapshotReason: `partner order ${o.id}`,
    });
    await signLicense(tx, config, (await loadLicenseContext(tx, ent.licenseId, true))!, actor, 'initial', now);
    licenceIds.push(ent.licenseId);
  }
  await tx`UPDATE partner_orders SET status = 'delivered', purchase_id = ${purchaseId}, delivered_at = ${now} WHERE id = ${o.id}`;
  if (o.credit && !o.credit_released_at) await audit(tx, actor, { action: 'partner.credit_consumed', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, amount: o.credit, currency: o.currency } });
  await audit(tx, actor, { action: 'partner.order_delivered', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, customerId: o.customer_id, purchaseId, licenseIds: licenceIds } });
  return { purchaseId, licenceIds };
}

/** The reseller's tax invoice: paid by card (with a payment reference), or to be paid by the due date. */
async function invoiceOrder(tx: Tx, config: Config, o: OrderRow, x: { licenceIds: string[]; purchaseId?: string; address: InvoiceAddress | null; reference?: string; now: Date }): Promise<{ id: string; no: string }> {
  const p = o.snapshot.price;
  const detail = [`For ${o.organisation_name}`, ...(x.licenceIds.length ? [`licence ${x.licenceIds.join(', ')}`] : []), ...(o.reference ? [`your reference ${o.reference}`] : [])].join(' · ');
  const inv = await issueInvoice(tx, {
    kind: 'purchase', livemode: o.livemode, customerId: o.partner_id, purchaseId: x.purchaseId ?? null, partnerOrderId: o.id,
    snapshot: {
      version: 1, seller: sellerFor(config), buyer: await buyerFor(tx, o.partner_id, x.address, null),
      lines: [{ description: o.snapshot.offer.name, detail, quantity: o.quantity, unitAmount: o.unit_amount, amount: o.subtotal }],
      currency: o.currency, subtotal: o.subtotal, discount: 0, tax: o.tax, taxLabel: o.tax > 0 && p.taxLabel && p.taxRateBps ? `${p.taxLabel} ${p.taxRateBps / 100}%` : null,
      total: o.total, paidAt: x.now.toISOString(), paymentReference: x.reference ?? o.id, summary: o.snapshot.offer.name,
      ...(o.credit ? { credit: o.credit } : {}),
      ...(o.due_at && o.total > o.credit ? { due: { at: o.due_at.toISOString(), howToPay: config.invoice.howToPay } } : {}),
    },
  });
  return { id: inv.id, no: invoiceNumber(config, inv.number, o.livemode) };
}

export const orderUrl = (config: Config, o: { id: string; partner_id: string }) => new URL(`/portal/partner/${o.partner_id}/orders/${o.id}`, config.publicBaseUrl).href;
export const billingEmail = async (db: Db, id: string) => (await db<{ e: string }[]>`SELECT billing_email AS e FROM customers WHERE id = ${id}`)[0]!.e;

/** Tell the reseller, with its invoice, and the customer, without any price. */
export async function tellDelivered(tx: Tx, config: Config, o: OrderRow, licenceIds: string[], invoice: { id: string } | null, invoiceText: string): Promise<void> {
  const [who] = await tx<{ partner: string; billing: string; support: string | null; person: string }[]>`
    SELECT coalesce(c.organisation_name, c.display_name) AS partner, c.billing_email AS billing, p.support_email AS support, u.email AS person FROM partners p JOIN customers c ON c.id = p.customer_id JOIN portal_users u ON u.id = ${o.placed_by} WHERE p.customer_id = ${o.partner_id}`;
  // Activation keys are never emailed for these orders: the customer reads them in its own portal.
  for (const to of new Set([who!.billing, who!.person])) {
    await enqueueEmail(tx, config, { businessKey: `partner_order:${o.id}:${to === who!.billing ? 'billing' : 'person'}`, templateKey: 'partner_order_delivered', to, invoiceId: invoice?.id ?? null, vars: {
      organisationName: o.organisation_name, productSummary: o.snapshot.offer.name, licenceIds: licenceIds.join(', '), reference: o.reference ?? 'none', invoiceText, orderUrl: orderUrl(config, o),
    } });
  }
  await emailManagers(tx, config, o.customer_id, `licence_supplied:${o.id}`, 'licence_supplied', {
    partnerName: who!.partner, organisationName: await nameOf(tx, o.customer_id), productSummary: o.snapshot.offer.name, licenceIds: licenceIds.join(', '), partnerContact: who!.support ? ` at ${who!.support}` : '',
  });
}

// ---------------------------------------------------------------------------------------------
// Reading orders
// ---------------------------------------------------------------------------------------------

export type OrderState = 'to_pay' | 'invoiced' | 'paying' | 'checking' | 'not_paid' | 'delivered' | 'refunded' | 'part_refunded' | 'disputed' | 'cancelled';
export interface OrderReturn { id: string; status: 'customer' | 'requested' | 'done' | 'declined'; reason: string; refund: number; off: number; credit: number; cost: number; note: string | null }
export interface OrderView {
  id: string; customer_id: string; organisation_name: string; product: string; sku: string; reference: string | null; quantity: number; currency: string; list_unit_amount: number; rate_bps: number; unit_amount: number; subtotal: number; tax: number; tax_label: string | null; total: number;
  created_at: Date; delivered_at: Date | null; placed_by: string; state: OrderState; pay_url: string | null; invoice_id: string | null; invoice_no: number | null; payment: 'card' | 'terms'; due_at: Date | null; owed: number; overdue: boolean; credit: number; return: OrderReturn | null; /** The customer must agree to a return. */ moved: boolean; livemode: boolean; licence_ids: string[];
}

/** Someone else looks after, or renews, a licence of the order `o`. Not when staff took the renewals from the seller itself, because it
 * stopped reselling: that was no decision of the customer. */
export const movedAway = (db: Db) => db`EXISTS (SELECT 1 FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id
  LEFT JOIN LATERAL (SELECT decided_by, from_partner FROM licence_handovers WHERE entitlement_id = e.id AND duty = 'renewals' ORDER BY created_at DESC, id DESC LIMIT 1) h ON true
  WHERE pl.purchase_id = o.purchase_id AND (e.support_by IS DISTINCT FROM o.partner_id OR (e.renewal_by IS DISTINCT FROM o.partner_id
    AND NOT (e.renewal_by IS NULL AND h.decided_by IS NOT DISTINCT FROM 'staff' AND h.from_partner IS NOT DISTINCT FROM o.partner_id))))`;

const orderRows = (db: Db, partnerId: string, orderId: string | null, unpaidOnly = false) => db<OrderView[]>`
  SELECT o.id, o.customer_id, o.organisation_name, o.snapshot->'offer'->>'name' AS product, o.snapshot->'offer'->>'sku' AS sku, o.reference, o.quantity, o.currency, o.list_unit_amount, o.rate_bps, o.unit_amount, o.subtotal, o.tax, o.snapshot->'price'->>'taxLabel' AS tax_label, o.total,
    o.created_at, o.delivered_at, o.livemode, o.payment, o.due_at, o.credit, ${movedAway(db)} AS moved,
    (SELECT jsonb_build_object('id', r.id, 'status', r.status, 'reason', r.reason, 'refund', r.refund, 'off', r.off, 'credit', r.credit, 'cost', r.cost, 'note', r.note) FROM partner_returns r WHERE r.order_id = o.id ORDER BY r.requested_at DESC, r.status = 'declined' LIMIT 1) AS return,
     coalesce(b.owed, 0)::bigint AS owed, coalesce(b.owed > 0 AND o.due_at < now(), false) AS overdue, u.email AS placed_by, CASE WHEN k.status = 'open' AND o.status = 'awaiting_payment' THEN k.stripe_checkout_url END AS pay_url, i.id AS invoice_id, i.number AS invoice_no,
    CASE WHEN p.status = 'refunded' OR k.refunded_at IS NOT NULL THEN 'refunded' WHEN p.status = 'partially_refunded' THEN 'part_refunded' WHEN p.status = 'disputed' THEN 'disputed' WHEN o.status = 'delivered' THEN 'delivered' WHEN o.status = 'cancelled' THEN 'cancelled' WHEN o.payment = 'terms' THEN 'invoiced'
      WHEN k.status = 'open' THEN 'to_pay' WHEN k.status = 'awaiting_payment' THEN 'paying' WHEN k.status = 'needs_review' THEN 'checking' ELSE 'not_paid' END AS state,
    coalesce((SELECT jsonb_agg(l.id ORDER BY l.id) FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id WHERE pl.purchase_id = o.purchase_id), '[]'::jsonb) AS licence_ids
  FROM partner_orders o JOIN portal_users u ON u.id = o.placed_by LEFT JOIN checkouts k ON k.id = o.checkout_id LEFT JOIN purchases p ON p.id = o.purchase_id LEFT JOIN customer_invoices i ON i.kind <> 'refund' AND (i.partner_order_id = o.id OR i.purchase_id = o.purchase_id) LEFT JOIN partner_order_balances b ON b.order_id = o.id
  WHERE o.partner_id = ${partnerId} AND (${orderId}::text IS NULL OR o.id = ${orderId}) AND (NOT ${unpaidOnly}::boolean OR b.owed > 0) ORDER BY o.created_at DESC LIMIT ${unpaidOnly ? 1000 : 200}`;

export async function listOrders(db: Db, config: Config, actor: Actor, partnerId: string): Promise<OrderView[]> {
  await openPartnerWorkspace(db, config, actor, partnerId, BILLING);
  return [...await orderRows(db, partnerId, null)];
}
export async function getOrder(db: Db, config: Config, actor: Actor, partnerId: string, orderId: string): Promise<OrderView> {
  await openPartnerWorkspace(db, config, actor, partnerId, BILLING);
  const [o] = await orderRows(db, partnerId, orderId);
  if (!o) throw notFound('Order');
  return o;
}
/** For staff. */
export async function staffOrders(db: Db, actor: Actor, partnerId: string): Promise<OrderView[]> {
  requirePermission(actor, 'partners:read');
  return [...await orderRows(db, partnerId, null)].map((o) => ({ ...o, pay_url: null }));
}
export interface HeldOrder { id: string; organisation_name: string; product: string; currency: string; total: number; card: number; missing: number; payment: string | null }
/** Card payments that arrived after the order's credit was released. Staff refund them, or collect what is missing. */
export async function heldOrders(db: Db, actor: Actor, partnerId: string, livemode: boolean): Promise<HeldOrder[]> {
  requirePermission(actor, 'partners:read');
  return [...await db<HeldOrder[]>`
    SELECT o.id, o.organisation_name, o.snapshot->'offer'->>'name' AS product, o.currency, o.total, o.total - o.credit AS card, o.credit AS missing, k.stripe_payment_ref AS payment
    FROM partner_orders o JOIN checkouts k ON k.id = o.checkout_id WHERE o.partner_id = ${partnerId} AND o.livemode = ${livemode} AND o.status <> 'delivered' AND o.credit_released_at IS NOT NULL AND k.status = 'needs_review' AND k.failure_reason IN ${db(LATE_PAYMENT)} ORDER BY o.created_at`];
}
/** Every order that still has money owed on it, however old. */
export async function staffUnpaidOrders(db: Db, actor: Actor, partnerId: string): Promise<OrderView[]> {
  requirePermission(actor, 'partners:read');
  return [...await orderRows(db, partnerId, null, true)].map((o) => ({ ...o, pay_url: null }));
}
