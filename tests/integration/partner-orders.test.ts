// Prepaid reseller orders (#118): the reseller pays its price and gets the invoice, the customer is the licensee.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { drainJobs } from '../../src/jobs/runner.ts';
import type { Actor } from '../../src/services/actor.ts';
import { receiveStripeWebhook, reconcileCheckouts } from '../../src/services/billing.ts';
import { createCheckout } from '../../src/services/checkout.ts';
import { addMember, listCustomerEntitlements } from '../../src/services/customers.ts';
import { getInvoice, listInvoices, renderInvoicePdf } from '../../src/services/invoices.ts';
import { getOrder as supportOrder } from '../../src/services/orders.ts';
import * as orders from '../../src/services/partner-orders.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { decidePartner } from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { seedProduct, seedServerProduct, superActor, testEnv } from '../helpers/fixtures.ts';
import { httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, pricedOffer, relate, signIn, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, fake: FakeStripe, stripe: StripeClient;
let kim: Actor, hana: Actor, kimIt: string, health: string, n = 0;
const admin = superActor();
const PRICE = 174930; // A$2,499.00 less 30%

const order = (over: Record<string, unknown> = {}, who = kim, partner = kimIt) => orders.placeOrder(sql, config, stripe, who, partner, { customerId: health, sku: 'server', unitAmount: PRICE, quantity: 1, reference: 'PO-77', idempotencyKey: `test-order-key-${++n}`, ...over });
const get = (id: string) => orders.getOrder(sql, config, kim, kimIt, id);
const sessionOf = async (id: string) => (await sql<{ s: string }[]>`SELECT k.stripe_checkout_session_id AS s FROM partner_orders o JOIN checkouts k ON k.id = o.checkout_id WHERE o.id = ${id}`)[0]!.s;
async function hook(type: string, object: Record<string, unknown>) {
  const ev = await fake.event(type, object);
  await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
  await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
  return (await sql<{ outcome: string }[]>`SELECT outcome FROM stripe_events WHERE id = ${ev.id}`)[0]!.outcome;
}
async function pay(id: string) {
  const s = await sessionOf(id);
  fake.completeSession(s, { email: 'accounts@kim.example' });
  return hook('checkout.session.completed', fake.publicSession(s));
}

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv({ PARTNERS_ENABLED: 'true', MAIL_TRANSPORT: 'disabled', OPERATOR_ALERT_EMAIL: 'ops@example.test' });
  fake = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: fake.url });
  config = loadConfig(env);
  stripe = new StripeClient({ secretKey: fake.secretKey, apiVersion: 'v', baseUrl: fake.url });
  const cu = await seedServerProduct(sql, config, admin), cd = await seedProduct(sql, config, admin);
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25, quantityScalesSeats: true }], 249900, { allowPromotionCodes: true, maxQuantity: 5 });
  await pricedOffer(sql, admin, 'desktop', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 3 }], 10000);
  await pricedOffer(sql, admin, 'yearly', [{ editionPolicyId: cd.editions.business, termType: 'subscription', seatsPerUnit: 1 }], 10000, { billing: 'recurring' });
  for (const p of [cu, cd]) await setPartnerRate(sql, admin, { kind: 'reseller', productId: p.productId, percent: 30 });
  kim = await person(sql, 'kim@kim.example'); hana = await person(sql, 'hana@health.example');
  kimIt = await approvedPartner(sql, 'Kim IT', kim);
  await sql`UPDATE customers SET billing_email = 'accounts@kim.example' WHERE id = ${kimIt}`;
  health = await organisation(sql, 'Department of Health', hana);
  await relate(sql, kimIt, health);
});
afterAll(async () => { await fake?.stop(); await drop?.(); });

describe('from order to licence', () => {
  it('through the pages: choose, pay, delivered', async () => {
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    const form = `/portal/partner/${kimIt}/orders/new?customer=${health}`;
    const html = await (await c.request(form)).text();
    expect(html).toMatch(/server: 1,749\.30 AUD plus GST 10%/);
    expect(html).not.toMatch(/yearly/);
    const key = /name="idempotencyKey" value="([^"]+)"/.exec(html)![1]!;
    const fields = { customerId: health, offer: `server|${PRICE}`, quantity: '1', reference: 'PO-1', idempotencyKey: key };
    const to = await submit(c, form, `/portal/partner/${kimIt}/orders`, fields);
    const [o] = await orders.listOrders(sql, config, kim, kimIt);
    expect(o).toMatchObject({ state: 'to_pay', unit_amount: PRICE, tax: 17493, total: 192423, reference: 'PO-1' });
    expect(to).toBe(o!.pay_url);
    expect(await submit(c, form, `/portal/partner/${kimIt}/orders`, fields)).toBe(to); // pressing twice is one order
    const s = fake.sessions.get(await sessionOf(o!.id))!;
    expect(s.amount_total).toBe(192423);
    expect(s._params).toMatchObject({ success_url: expect.stringContaining(`/portal/partner/${kimIt}/orders/${o!.id}`) });
    expect(s._params.allow_promotion_codes).toBeUndefined();
    expect(await (await c.request(`/portal/partner/${kimIt}/orders/${o!.id}`)).text()).toMatch(/Waiting for payment/);

    expect(await pay(o!.id)).toMatch(/^fulfilled partner order/);
    const done = await get(o!.id);
    expect(done).toMatchObject({ state: 'delivered' });
    expect(await (await c.request(`/portal/partner/${kimIt}/orders/${o!.id}`)).text()).toMatch(/Delivered[\s\S]*TEST-\S+ \(PDF\)/);

    // Invoices written before orders could be invoiced know only the purchase.
    await sql`ALTER TABLE customer_invoices DISABLE TRIGGER USER`;
    await sql`UPDATE customer_invoices SET partner_order_id = NULL WHERE partner_order_id = ${o!.id}`;
    await sql`ALTER TABLE customer_invoices ENABLE TRIGGER USER`;
    expect((await get(o!.id)).invoice_id).toBe(done.invoice_id);

    // The licence is the customer's, in its legal name, supplied by the reseller.
    const [e] = await listCustomerEntitlements(sql, health);
    expect(e).toMatchObject({ license_id: done.licence_ids[0], supplied_by: kimIt, organisation_name: 'Department of Health', status: 'active' });
    // One invoice, for the reseller only.
    expect(await listInvoices(sql, health)).toEqual([]);
    const inv = await getInvoice(sql, done.invoice_id!);
    expect(inv).toMatchObject({ customer_id: kimIt, total: 192423, snapshot: { tax: 17493, taxLabel: 'GST 10%', lines: [{ unitAmount: PRICE, amount: PRICE }] } });
    expect(renderInvoicePdf(config, inv).length).toBeGreaterThan(1000);
    expect((await c.request(`/portal/invoices/${inv.id}.pdf`)).headers.get('content-type')).toBe('application/pdf');
    expect((await lastEmail(sql, config, 'partner_order_delivered'))!.vars).toMatchObject({ organisationName: 'Department of Health', reference: 'PO-1' });

    // The customer hears about the licence and never about the price.
    const told = (await lastEmail(sql, config, 'licence_supplied'))!;
    expect(told).toMatchObject({ to: hana.label, vars: { partnerName: 'Kim IT' } });
    expect(JSON.stringify(told)).not.toMatch(/1,?749|1,?924|2,?499|por_/);
    const h = await signIn(env, sql, config, hana.label);
    const portal = await (await h.c.request('/portal')).text();
    expect(portal).toMatch(/Kim IT/);
    expect(portal).not.toMatch(/1,?749|1,?924|por_/);
    expect((await h.c.request(`/portal/invoices/${inv.id}.pdf`)).headers.get('location')).toMatch(/err=Invoice/);
  });

  it('activation keys are not emailed', async () => {
    const { orderId } = await order({ sku: 'desktop', unitAmount: 7000 });
    await pay(orderId);
    expect(JSON.stringify([await lastEmail(sql, config, 'partner_order_delivered'), await lastEmail(sql, config, 'licence_supplied')])).not.toMatch(/activation key/i);
    expect(await sql`SELECT 1 FROM email_outbox WHERE template_key = 'purchase_confirmation'`).toHaveLength(0);
  });

  it('a lost webhook is caught up, and repeats deliver once', async () => {
    const { orderId } = await order();
    const s = await sessionOf(orderId);
    fake.completeSession(s, { email: 'accounts@kim.example' });
    await sql`UPDATE checkouts SET created_at = now() - interval '1 hour' WHERE stripe_checkout_session_id = ${s}`;
    expect((await reconcileCheckouts(sql, config, stripe, 50)).join()).toMatch(/fulfilled partner order/);
    expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/duplicate/);
    expect((await get(orderId)).licence_ids).toHaveLength(1);
  });

  it('a supplied licence does not stop the customer buying the same one directly, or the reverse', async () => {
    const direct = await createCheckout(sql, config, stripe, { type: 'customer', id: null, label: 'storefront' }, { sku: 'server', currency: 'aud', quantity: 1, email: hana.label, idempotencyKey: `ck_${crypto.randomUUID()}`, name: 'Hana', businessName: 'Department of Health', country: 'AU' });
    expect(direct.status).toBe('open');
    // The reseller's own shopping for the same edition leaves this order's payment page open.
    const { orderId } = await order();
    await createCheckout(sql, config, stripe, kim, { sku: 'server', currency: 'aud', quantity: 1, email: kim.label, idempotencyKey: `ck_${crypto.randomUUID()}`, name: 'Kim', businessName: 'Kim IT', country: 'AU' }, { portalUserId: kim.id, customerId: kimIt });
    expect((await get(orderId)).state).toBe('to_pay');
  });
});

describe('refused', () => {
  it('wrong price, product, quantity, customer or person', async () => {
    await expect(order({ unitAmount: PRICE - 1 })).rejects.toThrow(/price changed/);
    await expect(order({ sku: 'yearly', unitAmount: 7000 })).rejects.toThrow(/one-time licences only/);
    await expect(order({ sku: 'nothing' })).rejects.toThrow(/not found/i);
    await expect(order({ quantity: 6 })).rejects.toThrow(/between 1 and 5/);
    await expect(order({ unitPrice: 1 })).rejects.toThrow();
    const stranger = await organisation(sql, 'Stranger', await person(sql, 'x@stranger.example'));
    await expect(order({ customerId: stranger })).rejects.toThrow(/not found/i);
    await expect(order({ customerId: kimIt })).rejects.toThrow(/not found/i);
    await expect(order({}, hana)).rejects.toThrow(/not found/i);
    await expect(order({}, { ...kim, mfaAt: null })).rejects.toThrow(/code/);
    const member = await person(sql, 'member@kim.example');
    await addMember(sql, admin, kimIt, member.label, 'member');
    await expect(order({}, member)).rejects.toThrow(/not found/i);
    const sales = await approvedPartner(sql, 'Sales Co', kim, 'sales');
    await relate(sql, sales, health);
    await expect(order({}, kim, sales)).rejects.toThrow(/Only resellers/);
  });
  it('the same key for a different order, and two at once make one', async () => {
    const same = await Promise.all([order({ idempotencyKey: 'same-key-0000001' }), order({ idempotencyKey: 'same-key-0000001' })]);
    expect(same[0]!.orderId).toBe(same[1]!.orderId);
    await expect(order({ idempotencyKey: 'same-key-0000001', quantity: 2 })).rejects.toThrow(/different details/);
  });
  it('a suspended reseller cannot order, but an order already paid is delivered', async () => {
    const { orderId } = await order();
    await decidePartner(sql, config, admin, kimIt, { decision: 'suspend', reason: 'Testing' });
    await expect(order()).rejects.toThrow(/not active/);
    expect(await pay(orderId)).toMatch(/^fulfilled/);
    await decidePartner(sql, config, admin, kimIt, { decision: 'reinstate', reason: 'Testing' });
    expect((await get(orderId)).state).toBe('delivered');
  });
  it('other resellers cannot see the order', async () => {
    const other = await person(sql, 'o@other.example');
    const otherIt = await approvedPartner(sql, 'Other IT', other);
    const { orderId } = await order();
    await expect(orders.getOrder(sql, config, other, otherIt, orderId)).rejects.toThrow(/not found/i);
    await expect(orders.getOrder(sql, config, other, kimIt, orderId)).rejects.toThrow(/not found/i);
    await expect(orders.cancelOrder(sql, config, stripe, other, otherIt, orderId)).rejects.toThrow(/not found/i);
  });
});

describe('when things go wrong', () => {
  it('Stripe is down: nothing is charged, and trying again uses the same order', async () => {
    fake.failNext(/POST \/v1\/checkout\/sessions$/, 500, 5);
    await expect(order({ idempotencyKey: 'retry-key-000001' })).rejects.toThrow(/unavailable/);
    fake.failures.length = 0;
    const r = await order({ idempotencyKey: 'retry-key-000001' });
    expect(r.payUrl).toBeTruthy();
    expect(await sql`SELECT 1 FROM partner_orders WHERE idempotency_key = 'retry-key-000001'`).toHaveLength(1);
  });
  it('an order started in test mode is never paid for in live mode', async () => {
    fake.failNext(/POST \/v1\/checkout\/sessions$/, 500, 5);
    await expect(order({ idempotencyKey: 'mode-key-0000001' })).rejects.toThrow(/unavailable/);
    fake.failures.length = 0;
    const before = fake.sessions.size;
    const live = new StripeClient({ secretKey: fake.secretKey.replace('sk_test_', 'sk_live_'), apiVersion: 'v', baseUrl: fake.url });
    expect(live.livemode).toBe(true);
    await expect(orders.placeOrder(sql, config, live, kim, kimIt, { customerId: health, sku: 'server', unitAmount: PRICE, quantity: 1, reference: 'PO-77', idempotencyKey: 'mode-key-0000001' })).rejects.toThrow(/no longer valid/);
    expect(fake.sessions.size).toBe(before);
  });
  it('support sees the emails to the reseller and to the customer', async () => {
    const { orderId } = await order();
    await pay(orderId);
    const [k] = await sql<{ checkout_id: string }[]>`SELECT checkout_id FROM partner_orders WHERE id = ${orderId}`;
    const email = async () => { const o = await supportOrder(sql, k!.checkout_id); return { step: o.steps.at(-1)!, templates: o.emails.map((e) => e.template_key).sort() }; };
    expect(await email()).toEqual({ step: { label: 'Email', state: 'waiting', detail: 'Queued.' }, templates: ['licence_supplied', 'partner_order_delivered', 'partner_order_delivered'] });
    // One that fails is what support needs to see, even when the others arrived.
    await sql`UPDATE email_outbox SET status = 'sent' WHERE business_key LIKE ${`%${orderId}%`} AND template_key = 'partner_order_delivered'`;
    await sql`UPDATE email_outbox SET status = 'dead', last_error = 'mailbox gone' WHERE business_key LIKE ${`%${orderId}%`} AND template_key = 'licence_supplied'`;
    expect((await email()).step).toMatchObject({ state: 'problem', detail: expect.stringContaining('mailbox gone') });
  });
  it('a different amount, or a customer who left, is held for staff and never delivered', async () => {
    const a = (await order()).orderId, b = (await order()).orderId;
    fake.sessions.get(await sessionOf(a))!.amount_total = 5;
    expect(await pay(a)).toMatch(/^held: paid 5/);
    expect((await get(a)).state).toBe('checking');
    await sql`UPDATE partner_relationships SET status = 'ended', ended_at = now() WHERE partner_id = ${kimIt} AND customer_id = ${health}`;
    expect(await pay(b)).toMatch(/^held: the customer no longer works/);
    await sql`UPDATE partner_relationships SET status = 'active', ended_at = NULL WHERE partner_id = ${kimIt} AND customer_id = ${health}`;
    expect(await sql`SELECT 1 FROM operator_alerts WHERE resolved_at IS NULL AND kind = 'order_not_delivered'`).toHaveLength(2);
    await expect(orders.cancelOrder(sql, config, stripe, kim, kimIt, a)).rejects.toThrow(/no longer be cancelled/);
  });
  it('cancelling closes the payment page; one already paid cannot be cancelled', async () => {
    const a = (await order()).orderId, b = (await order()).orderId;
    await orders.cancelOrder(sql, config, stripe, kim, kimIt, a);
    expect((await get(a)).state).toBe('cancelled');
    expect(fake.sessions.get(await sessionOf(a))!.status).toBe('expired');
    fake.completeSession(await sessionOf(b), { email: 'accounts@kim.example' });
    await expect(orders.cancelOrder(sql, config, stripe, kim, kimIt, b)).rejects.toThrow(/already paid/);
    expect(await hook('checkout.session.completed', fake.publicSession(await sessionOf(b)))).toMatch(/^fulfilled/);
  });
  it('cancelling while the payment page is opening does not leave a page that can be paid', async () => {
    fake.failNext(/POST \/v1\/checkout\/sessions$/, 500, 5);
    await expect(order({ idempotencyKey: 'opening-key-0001' })).rejects.toThrow(/unavailable/);
    fake.failures.length = 0;
    const [o] = await sql<{ id: string; checkout_id: string }[]>`SELECT id, checkout_id FROM partner_orders WHERE idempotency_key = 'opening-key-0001'`;
    let cancelling!: Promise<unknown>;
    await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM checkouts WHERE id = ${o!.checkout_id} FOR UPDATE`;
      cancelling = orders.cancelOrder(sql, config, stripe, kim, kimIt, o!.id).catch((e: Error) => e);
      for (let i = 0; i < 100 && !(await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length; i++) await new Promise((r) => setTimeout(r, 20));
      await tx`UPDATE checkouts SET status = 'open', stripe_checkout_session_id = 'cs_test_opening', stripe_checkout_url = 'https://checkout.stripe.com/c/opening' WHERE id = ${o!.checkout_id}`;
    });
    expect(String(await cancelling)).toMatch(/just opened/);
    expect((await get(o!.id)).state).toBe('to_pay');
  });
  it('a refund made in Stripe revokes the licence, credits the reseller and tells the customer', async () => {
    const { orderId } = await order();
    await pay(orderId);
    const o = await get(orderId);
    const ch = fake.charges.get(`ch_for_${fake.sessions.get(await sessionOf(orderId))!.payment_intent}`)!;
    Object.assign(ch, { amount_refunded: ch.amount, refunded: true });
    await hook('charge.refunded', ch);
    expect((await get(orderId)).state).toBe('refunded');
    expect((await listCustomerEntitlements(sql, health)).find((e) => e.license_id === o.licence_ids[0])!.status).toBe('revoked');
    expect((await listInvoices(sql, kimIt))[0]).toMatchObject({ kind: 'refund', total: 192423 });
    expect((await lastEmail(sql, config, 'refund_confirmation'))!.to).toBe('accounts@kim.example');
    expect((await lastEmail(sql, config, 'entitlement_revoked'))).toMatchObject({ to: hana.label, vars: { licenseId: o.licence_ids[0] } });
  });
  it('what was ordered can never change', async () => {
    await expect(sql`UPDATE partner_orders SET unit_amount = 1, subtotal = 1, total = 1, tax = 0`).rejects.toThrow();
  });
});
