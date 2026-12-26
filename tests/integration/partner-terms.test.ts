// Payment terms (#118): invoices with due dates, accounts with a limit, payments, and what stays visible.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import type { Actor } from '../../src/services/actor.ts';
import { listCustomerEntitlements } from '../../src/services/customers.ts';
import { getInvoice, listInvoices, renderInvoicePdf } from '../../src/services/invoices.ts';
import * as accounts from '../../src/services/partner-accounts.ts';
import * as orders from '../../src/services/partner-orders.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { decidePartner, listPartners, updatePartner } from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { bootstrapAdminToken, Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, pricedOffer, relate, signIn, signInStaff, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, stripe: StripeClient;
let kim: Actor, hana: Actor, id: string, health: string, n = 0;
const admin = superActor(), DAY = 86_400_000;
const PRICE = 70000, TOTAL = 77000; // A$1,000 less 30%, plus GST

const order = (over: Record<string, unknown> = {}, now = new Date()) => orders.placeOrder(sql, config, stripe, kim, id, { customerId: health, sku: 'server', unitAmount: PRICE, quantity: 1, payment: 'terms', idempotencyKey: `terms-order-key-${++n}`, ...over }, now).then((r) => r.orderId);
const get = (o: string) => orders.getOrder(sql, config, kim, id, o);
const pay = (o: string, amount = TOTAL, reference = `BANK-${++n}`) => accounts.recordPayment(sql, config, admin, o, { amount, reference });
const terms = (termsDays: number, creditLimit: number | null = null) => accounts.setTerms(sql, admin, id, { termsDays, creditLimit });
const licences = async () => (await listCustomerEntitlements(sql, health)).filter((l) => l.supplied_by === id).length;

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true', PARTNER_PAYMENT_INSTRUCTIONS: 'Pay to BSB 000-000, account 12345678.' });
  config = t.config; env = httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  // Invoiced orders never talk to Stripe: this address does not answer.
  stripe = new StripeClient({ secretKey: 'sk_test_none', apiVersion: 'v', baseUrl: 'http://127.0.0.1:1' });
  const cu = await seedServerProduct(sql, config, admin);
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  await sql`UPDATE price_versions SET effective_from = now() - interval '60 days'`; // so that a test can order in the past
  await setPartnerRate(sql, admin, { kind: 'reseller', productId: cu.productId, percent: 30 });
  kim = await person(sql, 'kim@kim.example'); hana = await person(sql, 'hana@health.example');
  health = await organisation(sql, 'Department of Health', hana);
});
afterAll(() => drop());
beforeEach(async () => {
  id = await approvedPartner(sql, `Kim IT ${++n}`, kim);
  await relate(sql, id, health);
});

describe('terms', () => {
  it('an account needs days to pay, in the code and in the database; only resellers have terms', async () => {
    await expect(terms(0, 100000)).rejects.toThrow(/needs payment terms/);
    await expect(sql`UPDATE partners SET terms_days = 0, credit_limit = 5 WHERE customer_id = ${id}`).rejects.toThrow(/partners_account_needs_terms/);
    for (const d of [0, 14, 30, 45]) expect(await terms(d)).toMatchObject({ termsDays: d });
    const sales = await approvedPartner(sql, 'Sales Co', kim, 'sales');
    await expect(accounts.setTerms(sql, admin, sales, { termsDays: 30, creditLimit: null })).rejects.toThrow(/Only resellers/);
    await expect(accounts.setTerms(sql, { ...admin, mfaAt: new Date(0) }, id, { termsDays: 30, creditLimit: null })).rejects.toThrow(/step-up/);
    await expect(accounts.setTerms(sql, kim, id, { termsDays: 30, creditLimit: 99999999 })).rejects.toThrow(/permission/);
  });
  it('a reseller without terms cannot order by invoice', async () => {
    await expect(order()).rejects.toThrow(/pays with each order/);
    expect(await orders.listOrders(sql, config, kim, id)).toEqual([]);
  });
});

describe('invoice first', () => {
  it('sends the invoice, and issues the licence only when the last of it is paid', async () => {
    await terms(14);
    const at = new Date();
    const o = await order({ reference: 'PO-9' }, at);
    expect(await get(o)).toMatchObject({ state: 'invoiced', owed: TOTAL, overdue: false, licence_ids: [], due_at: new Date(at.getTime() + 14 * DAY) });
    expect(await licences()).toBe(0);
    const inv = await getInvoice(sql, (await get(o)).invoice_id!);
    expect(inv).toMatchObject({ customer_id: id, total: TOTAL, snapshot: { tax: 7000, due: { howToPay: 'Pay to BSB 000-000, account 12345678.' } } });
    expect(new TextDecoder('latin1').decode(renderInvoicePdf(config, inv))).toMatch(/^(?![\s\S]*PAID)[\s\S]*DUE \d+/);
    expect(await lastEmail(sql, config, 'partner_invoice')).toMatchObject({ to: kim.label, invoiceId: inv.id, vars: { amount: '770.00 AUD', reference: 'PO-9' } });

    expect(await pay(o, 70000, 'FIRST')).toMatchObject({ owed: 7000, delivered: false });
    await expect(pay(o, 7000, 'first')).rejects.toThrow(/already recorded/);
    await expect(pay(o, 7001)).rejects.toThrow(/Only 70\.00 AUD/);
    await expect(orders.cancelOrder(sql, config, stripe, kim, id, o)).rejects.toThrow(/payment is recorded/);
    expect(await pay(o, 7000)).toMatchObject({ owed: 0, delivered: true });
    expect(await get(o)).toMatchObject({ state: 'delivered', owed: 0 });
    expect(await licences()).toBe(1);
    expect((await lastEmail(sql, config, 'partner_order_delivered'))!.vars.invoiceText).toMatch(/is paid/);
    expect(await lastEmail(sql, config, 'licence_supplied')).toMatchObject({ to: hana.label });
    await expect(pay(o, 1)).rejects.toThrow(/Nothing is owed/);
    expect(await listInvoices(sql, id)).toHaveLength(1);
  });
  it('an order cancelled before payment owes nothing and its invoice is adjusted', async () => {
    await terms(14);
    const o = await order();
    await orders.cancelOrder(sql, config, stripe, kim, id, o);
    expect(await get(o)).toMatchObject({ state: 'cancelled', owed: 0 });
    const [note] = await listInvoices(sql, id);
    expect(note).toMatchObject({ kind: 'refund', total: TOTAL });
    expect((await getInvoice(sql, note!.id)).snapshot.settlement).toMatch(/Nothing is owed/);
    await expect(pay(o)).rejects.toThrow(/Nothing is owed/);
    await expect(accounts.staffCancelOrder(sql, config, admin, o)).rejects.toThrow(/no longer be cancelled/);
  });
  it('nothing is issued if the customer left before the payment', async () => {
    await terms(14);
    const o = await order();
    await sql`UPDATE partner_relationships SET status = 'ended', ended_at = now() WHERE partner_id = ${id}`;
    await expect(pay(o)).rejects.toThrow(/no longer works with this partner/);
    await accounts.staffCancelOrder(sql, config, admin, o);
  });
});

describe('account', () => {
  it('issues at once up to the limit, exactly', async () => {
    await terms(30, 2 * TOTAL);
    const a = await order();
    expect(await get(a)).toMatchObject({ state: 'delivered', owed: TOTAL });
    expect((await getInvoice(sql, (await get(a)).invoice_id!)).snapshot.lines[0]!.detail).toMatch(/licence lic_/);
    await order();
    await expect(order()).rejects.toThrow(/bring what you owe to 2,310\.00 AUD. Your limit is 1,540\.00 AUD/);
    expect(await licences()).toBeGreaterThanOrEqual(2);
    expect(await orders.listOrders(sql, config, kim, id)).toHaveLength(2); // the refused one left nothing behind
    await pay(a);
    await order();
    expect((await accounts.accountSummary(sql, config, kim, id, false))).toMatchObject({ owed: 2 * TOTAL, available: 0, overdue: 0 });
  });
  it('ten orders at once never pass the limit, and one form sent twice is one order', async () => {
    await terms(30, 3 * TOTAL);
    const r = await Promise.allSettled(Array.from({ length: 10 }, () => order()));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
    expect((await accounts.accountSummary(sql, config, kim, id, false)).owed).toBe(3 * TOTAL);
    await terms(30, 4 * TOTAL);
    const same = await Promise.all([1, 2, 3].map(() => order({ idempotencyKey: `same-terms-key-${id}` })));
    expect(new Set(same).size).toBe(1);
  });
  it('an overdue invoice stops invoiced orders until it is paid', async () => {
    await terms(14, 10 * TOTAL);
    const o = await order({}, new Date(Date.now() - 15 * DAY));
    await expect(order()).rejects.toThrow(/overdue invoice of 770\.00 AUD/);
    expect((await listPartners(sql, admin, false)).find((p) => p.customer_id === id)).toMatchObject({ owed: TOTAL, overdue: TOTAL });
    await pay(o);
    await order();
  });
  it('a payment recorded by mistake is taken back once, and can be recorded again', async () => {
    await terms(30, 10 * TOTAL);
    const o = await order();
    const { entryId } = await pay(o, 1000, 'REF-A');
    expect(await accounts.correctPayment(sql, admin, entryId, 'Wrong amount')).toEqual({ owed: TOTAL });
    await expect(accounts.correctPayment(sql, admin, entryId, 'Wrong amount')).rejects.toThrow(/already taken back/);
    expect(await pay(o, TOTAL, 'REF-A')).toMatchObject({ owed: 0 });
    await expect(sql`UPDATE partner_entries SET amount = 1`).rejects.toThrow(/append-only/);
    await expect(sql`DELETE FROM partner_entries`).rejects.toThrow(/append-only/);
  });
  it('two payments at once cannot pay more than is owed', async () => {
    await terms(30, 10 * TOTAL);
    const o = await order();
    const r = await Promise.allSettled([pay(o), pay(o), pay(o)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((await get(o)).owed).toBe(0);
  });
  it('unpaid test orders never count against live ones', async () => {
    await terms(14, TOTAL);
    await order({}, new Date(Date.now() - 20 * DAY)); // test mode, overdue and at the limit
    const live = new StripeClient({ secretKey: 'sk_live_none', apiVersion: 'v', baseUrl: 'http://127.0.0.1:1' });
    const { orderId } = await orders.placeOrder(sql, config, live, kim, id, { customerId: health, sku: 'server', unitAmount: PRICE, quantity: 1, payment: 'terms', idempotencyKey: `live-order-key-${++n}` });
    expect(await get(orderId)).toMatchObject({ state: 'delivered', livemode: true, owed: TOTAL });
    expect(await accounts.accountSummary(sql, config, kim, id, true)).toMatchObject({ owed: TOTAL, overdue: 0, unpaid: [{ id: orderId }] });
    expect(await accounts.accountSummary(sql, config, kim, id, false)).toMatchObject({ owed: TOTAL, overdue: TOTAL });
  });
  it('kind and currency stay while there are terms or debts', async () => {
    await terms(30, 10 * TOTAL);
    const o = await order();
    await expect(updatePartner(sql, admin, id, { currency: 'usd' })).rejects.toThrow(/settle its invoices/);
    await terms(0);
    await expect(updatePartner(sql, admin, id, { kind: 'sales' })).rejects.toThrow(/settle its invoices/);
    await pay(o);
    expect(await updatePartner(sql, admin, id, { currency: 'usd' })).toMatchObject({ currency: 'usd' });
    // Taking back an AUD payment now would show an AUD debt as USD.
    const [e] = await sql<{ id: string }[]>`SELECT id FROM partner_entries WHERE order_id = ${o} AND kind = 'payment'`;
    await expect(accounts.correctPayment(sql, admin, e!.id, 'Wrong order')).rejects.toThrow(/set their currency back to AUD/i);
    await updatePartner(sql, admin, id, { currency: 'aud' });
    expect(await accounts.correctPayment(sql, admin, e!.id, 'Wrong order')).toEqual({ owed: TOTAL });
  });
  it('an old unpaid invoice stays within reach of staff, however many orders follow', async () => {
    await terms(30, 1000 * TOTAL);
    const old = await order();
    await sql`INSERT INTO partner_orders (id, partner_id, customer_id, organisation_name, placed_by, idempotency_key, offer_id, price_version_id, quantity, currency, list_unit_amount, rate_bps, unit_amount, subtotal, tax, total, snapshot, livemode, status, created_at)
      SELECT 'por_later_' || ${id} || g, partner_id, customer_id, organisation_name, placed_by, 'later-order-key-' || g, offer_id, price_version_id, quantity, currency, list_unit_amount, rate_bps, unit_amount, subtotal, tax, total, snapshot, livemode, 'cancelled', now() + g * interval '1 second'
      FROM partner_orders, generate_series(1, 205) g WHERE id = ${old}`;
    expect((await orders.staffOrders(sql, admin, id)).map((o) => o.id)).not.toContain(old);
    expect((await orders.staffUnpaidOrders(sql, admin, id)).map((o) => o.id)).toEqual([old]);
    const c = await signInStaff(env, sql, config);
    expect(await (await c.request(`/admin/partners/${id}`)).text()).toContain(`/admin/partner-orders/${old}/payments`);
  });
});

describe('pages', () => {
  it('a suspended reseller still sees and can download what it owes, and cannot order', async () => {
    await terms(30, 10 * TOTAL);
    const o = await order();
    const { invoice_id } = await get(o);
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    const form = `/portal/partner/${id}/orders/new?customer=${health}`;
    expect(await (await c.request(form)).text()).toMatch(/By invoice, due in 30 days[\s\S]*By card now/);
    expect(await submit(c, form, `/portal/partner/${id}/orders`, { customerId: health, offer: `server|${PRICE}`, quantity: '1', payment: 'terms', idempotencyKey: `page-order-key-${++n}` })).toMatch(/orders\/por_/);
    expect(await (await c.request(`/portal/partner/${id}/orders`)).text()).toMatch(/You owe 1,540\.00 AUD/);
    await decidePartner(sql, config, admin, id, { decision: 'suspend', reason: 'Testing' });
    const page = await (await c.request(`/portal/partner/${id}`)).text();
    expect(page).toMatch(/suspended[\s\S]*You owe 1,540\.00 AUD[\s\S]*BSB 000-000/);
    expect((await c.request(`/portal/invoices/${invoice_id}.pdf`)).headers.get('content-type')).toBe('application/pdf');
    await expect(order()).rejects.toThrow(/not active/);
    await expect(accounts.accountSummary(sql, config, hana, id, false)).rejects.toThrow(/not found/i);
  });
  it('staff do it all through the admin pages', async () => {
    const c = await signInStaff(env, sql, config), at = `/admin/partners/${id}`;
    const text = async (p = at) => (await c.request(p)).text();
    expect(await submit(c, at, `${at}/terms`, { termsDays: '30', creditLimit: 'lots' })).toBe('status 422');
    expect(await submit(c, at, `${at}/terms`, { termsDays: '30', creditLimit: '1,540.00' })).toMatch(/Terms saved/);
    expect(await text()).toMatch(/Limit 1,540\.00 AUD/);
    const o = await order();
    expect(await submit(c, at, `/admin/partner-orders/${o}/payments`, { partnerId: id, currency: 'aud', amount: '70', reference: 'BANK-UI' })).toMatch(/Payment recorded/);
    expect(await text()).toMatch(/Owes <strong>700\.00 AUD/);
    const entry = /partner-payments\/(ple_[^/]+)\/correct/.exec(await text())![1]!;
    expect(await submit(c, at, `/admin/partner-payments/${entry}/correct`, { partnerId: id, reason: 'Wrong partner' })).toMatch(/taken back/);
    expect(await text('/admin/partners')).toMatch(/770\.00 AUD/);
    expect(await submit(c, '/admin/partners/rates', '/admin/partners/rates', { kind: 'reseller', productId: 'custodia', partnerId: id, percent: '35' })).toMatch(/Rate saved/);
    expect(await submit(c, at, at, { kind: 'reseller', currency: 'USD', supportEmail: '' })).toBe('status 409');
  });
  it('staff do it all through the API', async () => {
    const api = new Client(env);
    const { token } = await bootstrapAdminToken(sql, config, ['partners:read', 'partners:manage']);
    const call = async (method: string, path: string, json?: unknown) => { const r = await api.request(`/api/admin/v1${path}`, { method, token, json, headers: { 'idempotency-key': `api-terms-${++n}` } }); return { status: r.status, body: await r.json() as Record<string, unknown> }; };
    expect((await call('PUT', `/partners/${id}/terms`, { termsDays: 30, creditLimit: null })).status).toBe(200);
    const o = await order(), gone = await order();
    expect((await call('POST', `/partner-orders/${o}/payments`, { amount: TOTAL, reference: 'API' }))).toMatchObject({ status: 201, body: { delivered: true } });
    expect((await call('POST', `/partner-orders/${gone}/cancel`, {})).status).toBeGreaterThanOrEqual(400);
    expect((await call('POST', `/partner-orders/${gone}/cancel`, { confirm: gone })).status).toBe(200);
    expect((await call('GET', `/partners/${id}/account`)).body).toMatchObject({ owed: 0, termsDays: 30 });
    const { token: weak } = await bootstrapAdminToken(sql, config, ['partners:read']);
    expect((await api.request(`/api/admin/v1/partner-orders/${o}/payments`, { method: 'POST', token: weak, json: { amount: 1, reference: 'x' }, headers: { 'idempotency-key': 'weak-payment-1' } })).status).toBe(403);
  });
});
