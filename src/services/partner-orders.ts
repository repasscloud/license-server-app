// Orders a reseller places for its customer. The reseller pays its own price and gets the invoice.
// The customer is the licensee, gets the licence, and is never told what the reseller paid.

import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db, Sql, Tx } from '../db/client.ts';
import { computeEffectivePolicy, EffectivePolicySchema, validatePolicy } from '../domain/policy.ts';
import { StripeError, type StripeClient } from '../integrations/stripe.ts';
import { AppError, conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { BILLING } from './access.ts';
import { requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { loadPolicyRows, resolvePurchasable } from './catalogue.ts';
import { startStripeSession, type CheckoutSnapshot } from './checkout.ts';
import { enqueueEmail } from './email.ts';
import { emailManagers } from './grants.ts';
import { buyerFor, invoiceNumber, issueInvoice, sellerFor, type InvoiceAddress } from './invoices.ts';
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
}).strict();

export interface OrderRow {
  id: string; partner_id: string; customer_id: string; organisation_name: string; placed_by: string; idempotency_key: string; reference: string | null; offer_id: string; price_version_id: string; quantity: number; currency: string;
  list_unit_amount: number; rate_bps: number; unit_amount: number; subtotal: number; tax: number; total: number; snapshot: CheckoutSnapshot; livemode: boolean;
  status: 'awaiting_payment' | 'delivered' | 'cancelled'; checkout_id: string | null; purchase_id: string | null; created_at: Date; delivered_at: Date | null;
}

const nameOf = async (db: Db, id: string) => (await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${id}`)[0]!.name;

/** Place an order and return where to pay for it. Sending the same key again returns the same order. */
export async function placeOrder(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, partnerId: string, raw: unknown, now = new Date()): Promise<{ orderId: string; payUrl: string | null }> {
  const partner = await openPartnerWorkspace(sql, config, actor, partnerId, BILLING);
  if (partner.kind !== 'reseller') throw new AppError('forbidden', 'Only resellers place orders. Your customers buy from us directly.');
  const input = OrderInput.parse(raw);
  if (config.stripeProblem) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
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
    await sql.begin(async (tx) => {
      // Decided again under a lock, so nobody orders while being suspended or after the customer left.
      const [ok] = await tx`SELECT 1 FROM partners p JOIN partner_relationships r ON r.partner_id = p.customer_id AND r.customer_id = ${input.customerId} AND r.status = 'active'
        WHERE p.customer_id = ${partnerId} AND p.status = 'approved' AND p.kind = 'reseller' FOR SHARE`;
      if (!ok) throw conflict('You can no longer order for this customer');
      const made = await tx`
        INSERT INTO partner_orders (id, partner_id, customer_id, organisation_name, placed_by, idempotency_key, reference, offer_id, price_version_id, quantity, currency, list_unit_amount, rate_bps, unit_amount, subtotal, tax, total, snapshot, livemode)
        VALUES (${id}, ${partnerId}, ${input.customerId}, ${licensee}, ${actor.id}, ${input.idempotencyKey}, ${input.reference}, ${offer.id}, ${price.id}, ${input.quantity}, ${price.currency}, ${price.unit_amount}, ${rate}, ${unitAmount},
                ${subtotal}, ${tax}, ${subtotal + tax}, ${tx.json(snapshot as never)}, ${stripe.livemode}) ON CONFLICT (partner_id, idempotency_key) DO NOTHING RETURNING id`;
      if (!made.length) return; // the same form, sent twice at once
      const checkoutId = newId('chk');
      await tx`
        INSERT INTO checkouts (id, idempotency_key, customer_id, portal_user_id, email, offer_id, price_version_id, quantity, currency, unit_amount, expected_subtotal, mode, snapshot, status, expires_at, livemode)
        VALUES (${checkoutId}, ${id}, ${partnerId}, ${actor.id}, ${actor.label}, ${offer.id}, ${price.id}, ${input.quantity}, ${price.currency}, ${unitAmount}, ${subtotal}, 'payment', ${tx.json(snapshot as never)}, 'creating',
                ${new Date(now.getTime() + 23 * 3600_000)}, ${stripe.livemode})`;
      await tx`UPDATE partner_orders SET checkout_id = ${checkoutId} WHERE id = ${id}`;
      await audit(tx, actor, { action: 'partner.order_placed', resourceType: 'partner_order', resourceId: id, detail: { partnerId, customerId: input.customerId, sku: offer.sku, quantity: input.quantity, rateBps: rate, total: subtotal + tax, currency: price.currency } });
    });
    [order] = await sql<OrderRow[]>`SELECT * FROM partner_orders WHERE partner_id = ${partnerId} AND idempotency_key = ${input.idempotencyKey}`;
  }
  if (order!.customer_id !== input.customerId || order!.snapshot.offer.sku !== input.sku || order!.quantity !== input.quantity) throw conflict('This order was already placed with different details');
  if (order!.livemode !== stripe.livemode) throw conflict('This order is no longer valid. Please start a new one.');
  const [chk] = await sql<{ status: string; stripe_checkout_url: string | null; stripe_checkout_session_id: string | null }[]>`SELECT status, stripe_checkout_url, stripe_checkout_session_id FROM checkouts WHERE id = ${order!.checkout_id}`;
  if (chk!.stripe_checkout_session_id || order!.status !== 'awaiting_payment') return { orderId: order!.id, payUrl: chk!.status === 'open' ? chk!.stripe_checkout_url : null };
  const v = await startStripeSession(sql, config, stripe, actor, order!.checkout_id!, now);
  return { orderId: order!.id, payUrl: v.url };
}

/** Withdraw an order that is not paid yet. */
export async function cancelOrder(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, partnerId: string, orderId: string): Promise<void> {
  await openPartnerWorkspace(sql, config, actor, partnerId, BILLING);
  const [o] = await sql<{ status: string; checkout_id: string | null; session: string | null; state: string | null }[]>`
    SELECT o.status, o.checkout_id, k.stripe_checkout_session_id AS session, k.status AS state FROM partner_orders o LEFT JOIN checkouts k ON k.id = o.checkout_id WHERE o.id = ${orderId} AND o.partner_id = ${partnerId}`;
  if (!o) throw notFound('Order');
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

export interface CardPayment { checkoutId: string; paymentIntentId: string | null; reference: string; total: number | null; tax: number; address: InvoiceAddress | null }

/** The reseller paid by card. Returns why it cannot be delivered, or null once it is. The caller holds the checkout lock. */
export async function deliverPaidOrder(tx: Tx, config: Config, actor: Actor, orderId: string, pay: CardPayment, now: Date): Promise<string | null> {
  const [o] = await tx<OrderRow[]>`SELECT * FROM partner_orders WHERE id = ${orderId} FOR UPDATE`;
  if (!o || o.checkout_id !== pay.checkoutId) return 'the partner order does not match this payment';
  if (o.status !== 'awaiting_payment') return `the partner order is ${o.status}`;
  if (pay.total !== o.total || pay.tax !== o.tax) return `paid ${pay.total} with tax ${pay.tax}, expected ${o.total} with tax ${o.tax}`;
  // Suspending a partner stops new orders, not one that is already paid. A customer who left gets nothing new.
  const [rel] = await tx`SELECT 1 FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active' WHERE r.partner_id = ${o.partner_id} AND r.customer_id = ${o.customer_id} AND r.status = 'active' FOR SHARE`;
  if (!rel) return 'the customer no longer works with this partner';
  await deliver(tx, config, actor, o, pay, now);
  return null;
}

async function deliver(tx: Tx, config: Config, actor: Actor, o: OrderRow, pay: CardPayment, now: Date): Promise<void> {
  const purchaseId = newId('pur'), lineId = newId('pul');
  await tx`INSERT INTO purchases (id, customer_id, checkout_id, source, stripe_payment_intent_id, currency, amount_subtotal, amount_tax, amount_total)
           VALUES (${purchaseId}, ${o.partner_id}, ${pay.checkoutId}, 'stripe_checkout', ${pay.paymentIntentId}, ${o.currency}, ${o.subtotal}, ${o.tax}, ${o.total})`;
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
  const p = o.snapshot.price;
  const invoice = o.total > 0 ? await issueInvoice(tx, {
    kind: 'purchase', livemode: o.livemode, customerId: o.partner_id, purchaseId,
    snapshot: {
      version: 1, seller: sellerFor(config), buyer: await buyerFor(tx, o.partner_id, pay.address, null),
      lines: [{ description: o.snapshot.offer.name, detail: `For ${o.organisation_name} · licence ${licenceIds.join(', ')}${o.reference ? ` · your reference ${o.reference}` : ''}`, quantity: o.quantity, unitAmount: o.unit_amount, amount: o.subtotal }],
      currency: o.currency, subtotal: o.subtotal, discount: 0, tax: o.tax, taxLabel: o.tax > 0 && p.taxLabel && p.taxRateBps ? `${p.taxLabel} ${p.taxRateBps / 100}%` : null,
      total: o.total, paidAt: now.toISOString(), paymentReference: pay.reference, summary: o.snapshot.offer.name,
    },
  }) : null;
  await audit(tx, actor, { action: 'partner.order_delivered', resourceType: 'partner_order', resourceId: o.id, detail: { partnerId: o.partner_id, customerId: o.customer_id, purchaseId, licenseIds: licenceIds } });
  const [who] = await tx<{ partner: string; billing: string; support: string | null; person: string }[]>`
    SELECT coalesce(c.organisation_name, c.display_name) AS partner, c.billing_email AS billing, p.support_email AS support, u.email AS person FROM partners p JOIN customers c ON c.id = p.customer_id JOIN portal_users u ON u.id = ${o.placed_by} WHERE p.customer_id = ${o.partner_id}`;
  // Activation keys are never emailed for these orders: the customer reads them in its own portal.
  for (const to of new Set([who!.billing, who!.person])) {
    await enqueueEmail(tx, config, { businessKey: `partner_order:${o.id}:${to === who!.billing ? 'billing' : 'person'}`, templateKey: 'partner_order_delivered', to, invoiceId: invoice?.id ?? null, vars: {
      organisationName: o.organisation_name, productSummary: o.snapshot.offer.name, licenceIds: licenceIds.join(', '), reference: o.reference ?? 'none',
      invoiceText: invoice ? `Invoice ${invoiceNumber(config, invoice.number, o.livemode)} is attached (PDF).` : '', orderUrl: new URL(`/portal/partner/${o.partner_id}/orders/${o.id}`, config.publicBaseUrl).href,
    } });
  }
  await emailManagers(tx, config, o.customer_id, `licence_supplied:${o.id}`, 'licence_supplied', {
    partnerName: who!.partner, organisationName: await nameOf(tx, o.customer_id), productSummary: o.snapshot.offer.name, licenceIds: licenceIds.join(', '), partnerContact: who!.support ? ` at ${who!.support}` : '',
  });
}

// ---------------------------------------------------------------------------------------------
// Reading orders
// ---------------------------------------------------------------------------------------------

export type OrderState = 'to_pay' | 'paying' | 'checking' | 'not_paid' | 'delivered' | 'refunded' | 'part_refunded' | 'disputed' | 'cancelled';
export interface OrderView {
  id: string; customer_id: string; organisation_name: string; product: string; sku: string; reference: string | null; quantity: number; currency: string; list_unit_amount: number; rate_bps: number; unit_amount: number; subtotal: number; tax: number; tax_label: string | null; total: number;
  created_at: Date; delivered_at: Date | null; placed_by: string; state: OrderState; pay_url: string | null; invoice_id: string | null; invoice_no: number | null; livemode: boolean; licence_ids: string[];
}

const orderRows = (db: Db, partnerId: string, orderId: string | null) => db<OrderView[]>`
  SELECT o.id, o.customer_id, o.organisation_name, o.snapshot->'offer'->>'name' AS product, o.snapshot->'offer'->>'sku' AS sku, o.reference, o.quantity, o.currency, o.list_unit_amount, o.rate_bps, o.unit_amount, o.subtotal, o.tax, o.snapshot->'price'->>'taxLabel' AS tax_label, o.total,
    o.created_at, o.delivered_at, o.livemode, u.email AS placed_by, CASE WHEN k.status = 'open' AND o.status = 'awaiting_payment' THEN k.stripe_checkout_url END AS pay_url, i.id AS invoice_id, i.number AS invoice_no,
    CASE WHEN p.status = 'refunded' OR k.refunded_at IS NOT NULL THEN 'refunded' WHEN p.status = 'partially_refunded' THEN 'part_refunded' WHEN p.status = 'disputed' THEN 'disputed' WHEN o.status = 'delivered' THEN 'delivered' WHEN o.status = 'cancelled' THEN 'cancelled'
      WHEN k.status = 'open' THEN 'to_pay' WHEN k.status = 'awaiting_payment' THEN 'paying' WHEN k.status = 'needs_review' THEN 'checking' ELSE 'not_paid' END AS state,
    coalesce((SELECT jsonb_agg(l.id ORDER BY l.id) FROM purchase_lines pl JOIN entitlements e ON e.purchase_line_id = pl.id JOIN licenses l ON l.entitlement_id = e.id WHERE pl.purchase_id = o.purchase_id), '[]'::jsonb) AS licence_ids
  FROM partner_orders o JOIN portal_users u ON u.id = o.placed_by LEFT JOIN checkouts k ON k.id = o.checkout_id LEFT JOIN purchases p ON p.id = o.purchase_id LEFT JOIN customer_invoices i ON i.purchase_id = o.purchase_id
  WHERE o.partner_id = ${partnerId} AND (${orderId}::text IS NULL OR o.id = ${orderId}) ORDER BY o.created_at DESC LIMIT 200`;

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
