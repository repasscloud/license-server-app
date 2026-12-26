// Returns logged by the reseller: everything back within 7 days, account credit after that, and spending that credit.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { drainJobs } from '../../src/jobs/runner.ts';
import type { Actor } from '../../src/services/actor.ts';
import { collectHeldOrder, receiveStripeWebhook } from '../../src/services/billing.ts';
import { listCustomerEntitlements } from '../../src/services/customers.ts';
import { getInvoice, listInvoices, renderInvoicePdf } from '../../src/services/invoices.ts';
import * as accounts from '../../src/services/partner-accounts.ts';
import * as orders from '../../src/services/partner-orders.ts';
import * as returns from '../../src/services/partner-returns.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { updatePartner } from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { seedServerProduct, superActor, testEnv } from '../helpers/fixtures.ts';
import { httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, pricedOffer, relate, signIn, signInStaff, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, fake: FakeStripe, stripe: StripeClient;
let kim: Actor, hana: Actor, id: string, health: string, n = 0;
const admin = superActor(), DAY = 86_400_000, PRICE = 70000, TOTAL = 77000;
const at = (days: number) => new Date(Date.now() + days * DAY);

const order = (over: Record<string, unknown> = {}) => orders.placeOrder(sql, config, stripe, kim, id, { customerId: health, sku: 'server', unitAmount: PRICE, quantity: 1, payment: 'terms', idempotencyKey: `return-order-key-${++n}`, ...over }).then((r) => r.orderId);
const get = (o: string) => orders.getOrder(sql, config, kim, id, o);
const sessionOf = async (o: string) => (await sql<{ s: string }[]>`SELECT k.stripe_checkout_session_id AS s FROM partner_orders o JOIN checkouts k ON k.id = o.checkout_id WHERE o.id = ${o}`)[0]!.s;
const jobs = () => drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
async function hook(type: string, object: Record<string, unknown>) {
  const ev = await fake.event(type, object);
  await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
  await jobs();
  return (await sql<{ outcome: string }[]>`SELECT outcome FROM stripe_events WHERE id = ${ev.id}`)[0]!.outcome;
}
async function byCard(over: Record<string, unknown> = {}) {
  const o = await order({ payment: 'card', ...over }), s = await sessionOf(o);
  fake.completeSession(s, { email: kim.label });
  expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^fulfilled/);
  return { o, charge: fake.charges.get(`ch_for_${fake.sessions.get(s)!.payment_intent}`)! };
}
const giveBack = (o: string, now = new Date(), over: Record<string, unknown> = {}, who = kim) => returns.requestReturn(sql, config, stripe, who, id, o, { reason: 'Does not suit them', removed: true, ...over }, now);
const decide = (o: string, decision: 'approve' | 'decline', note = 'Checked') => get(o).then((v) => returns.decideReturn(sql, config, admin, v.return!.id, { decision, note }));
const account = () => accounts.accountSummary(sql, config, kim, id, false);
const licence = async (o: string) => { const l = (await get(o)).licence_ids[0]; return (await listCustomerEntitlements(sql, health)).find((e) => e.license_id === l)!.status; };
/** Credit from a paid invoice that was returned in time. */
async function credit() { const o = await order(); await accounts.recordPayment(sql, config, admin, o, { amount: (await get(o)).owed, reference: `B-${++n}` }); await giveBack(o); }

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv({ PARTNERS_ENABLED: 'true', MAIL_TRANSPORT: 'disabled', OPERATOR_ALERT_EMAIL: 'ops@example.test' });
  fake = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: fake.url });
  config = loadConfig(env);
  stripe = new StripeClient({ secretKey: fake.secretKey, apiVersion: 'v', baseUrl: fake.url });
  const cu = await seedServerProduct(sql, config, admin);
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  await pricedOffer(sql, admin, 'small', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 1 }], 1000);
  await setPartnerRate(sql, admin, { kind: 'reseller', productId: cu.productId, percent: 30 });
  kim = await person(sql, 'kim@kim.example'); hana = await person(sql, 'hana@health.example');
  health = await organisation(sql, 'Department of Health', hana);
});
afterAll(async () => { await fake?.stop(); await drop?.(); });
beforeEach(async () => {
  id = await approvedPartner(sql, `Kim IT ${++n}`, kim);
  await relate(sql, id, health);
  await accounts.setTerms(sql, admin, id, { termsDays: 30, creditLimit: 10 * TOTAL });
});

describe('within 7 days', () => {
  it('a card payment goes back to the card once, and the licence ends', async () => {
    const { o, charge } = await byCard();
    await giveBack(o);
    expect(await get(o)).toMatchObject({ state: 'refunded', return: { status: 'done', refund: TOTAL, credit: 0, off: 0, cost: 0 } });
    expect(await licence(o)).toBe('revoked');
    expect((await lastEmail(sql, config, 'entitlement_revoked'))).toMatchObject({ to: hana.label });
    const [note] = await listInvoices(sql, id);
    expect(note).toMatchObject({ kind: 'refund', total: TOTAL });
    expect(await lastEmail(sql, config, 'partner_return')).toMatchObject({ to: kim.label, invoiceId: note!.id, vars: { outcome: expect.stringContaining('770.00 AUD goes back to your card') } });
    expect(charge.amount_refunded).toBe(0); // sent by a background job, so a Stripe outage cannot lose it
    fake.failNext(/POST \/v1\/refunds$/, 500, 5);
    await jobs();
    expect(charge.amount_refunded).toBe(0);
    fake.failures.length = 0;
    await sql`UPDATE outbox_jobs SET run_after = now() WHERE status <> 'done'`;
    await jobs();
    expect(charge).toMatchObject({ amount_refunded: TOTAL, refunded: true });
    expect(await hook('charge.refunded', charge)).toMatch(/already returned/);
    expect(await listInvoices(sql, id)).toHaveLength(2);
    await expect(giveBack(o)).rejects.toThrow(/cannot be returned/);
  });
  it('an unpaid invoice comes off what is owed; money already paid becomes credit in full', async () => {
    const a = await order(), b = await order();
    await giveBack(a);
    expect(await get(a)).toMatchObject({ state: 'refunded', owed: 0, return: { off: TOTAL, credit: 0, refund: 0 } });
    expect(await account()).toMatchObject({ owed: TOTAL, credit: 0 });
    await accounts.recordPayment(sql, config, admin, b, { amount: 20000, reference: 'PART' });
    await giveBack(b);
    expect((await get(b)).return).toMatchObject({ off: 57000, credit: 20000 });
    expect(await account()).toMatchObject({ owed: 0, credit: 20000 });
  });
  it('only a delivered order, once, by the right people, with the file removed', async () => {
    const o = await order();
    await expect(giveBack(o, new Date(), { removed: false })).rejects.toThrow();
    await expect(giveBack(o, new Date(), { reason: '' })).rejects.toThrow();
    await expect(giveBack(o, new Date(), {}, hana)).rejects.toThrow(/not found/i);
    const both = await Promise.allSettled([giveBack(o), giveBack(o)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await accounts.setTerms(sql, admin, id, { termsDays: 14, creditLimit: null });
    await expect(giveBack(await order())).rejects.toThrow(/cannot be returned/); // invoiced, no licence yet: cancel it
  });
  it('not while the customer has left, or the payment is disputed', async () => {
    const o = await order();
    await sql`UPDATE partner_relationships SET status = 'ended', ended_at = now() WHERE partner_id = ${id}`;
    await sql`UPDATE customers SET status = 'disabled' WHERE id = ${health}`;
    await expect(giveBack(o)).rejects.toThrow(/cannot be asked/);
    await sql`UPDATE customers SET status = 'active' WHERE id = ${health}`;
    await sql`UPDATE partner_relationships SET status = 'active', ended_at = NULL WHERE partner_id = ${id}`;
    await sql`UPDATE purchases SET status = 'disputed' WHERE id = (SELECT purchase_id FROM partner_orders WHERE id = ${o})`;
    await expect(giveBack(o)).rejects.toThrow(/cannot be returned/);
  });
});

describe('after 7 days', () => {
  it('waits for staff, then gives credit less the card processing cost', async () => {
    const { o, charge } = await byCard();
    await giveBack(o, at(7.1));
    expect(await get(o)).toMatchObject({ state: 'delivered', return: { status: 'requested', refund: 0, credit: TOTAL - 1378, cost: 1378 } }); // 1.75% + 30c, from Stripe
    expect(await licence(o)).toBe('active');
    expect(await account()).toMatchObject({ credit: 0 });
    expect((await lastEmail(sql, config, 'operator_alert'))!.vars.summary).toMatch(/return/i);
    await expect(giveBack(o, at(8))).rejects.toThrow(/already asked/);
    await decide(o, 'approve');
    expect(await get(o)).toMatchObject({ state: 'refunded', return: { status: 'done' } });
    expect(await licence(o)).toBe('revoked');
    expect(await account()).toMatchObject({ credit: TOTAL - 1378 });
    expect((await listInvoices(sql, id))[0]).toMatchObject({ kind: 'refund', total: TOTAL - 1378 });
    await jobs();
    expect(charge.amount_refunded).toBe(0);
    expect(await sql`SELECT 1 FROM operator_alerts WHERE kind = 'return_waiting' AND resolved_at IS NULL`).toHaveLength(0);
    await expect(returns.decideReturn(sql, config, admin, (await get(o)).return!.id, { decision: 'approve', note: 'x' })).rejects.toThrow(/already decided/);
  });
  it('declined: the licence stays, the reseller is told why and may ask again', async () => {
    const o = await order();
    await giveBack(o, at(20));
    await decide(o, 'decline', 'Used for 20 days');
    expect(await get(o)).toMatchObject({ state: 'delivered', owed: TOTAL, return: { status: 'declined', note: 'Used for 20 days' } });
    expect((await lastEmail(sql, config, 'partner_return'))!.vars.outcome).toMatch(/Used for 20 days/);
    await giveBack(o, at(21));
    // Paid while waiting: decided on what is true at that moment. No card, so no cost.
    await accounts.recordPayment(sql, config, admin, o, { amount: TOTAL, reference: 'LATE' });
    await decide(o, 'approve');
    expect((await get(o)).return).toMatchObject({ off: 0, credit: TOTAL, cost: 0 });
  });
  it('only staff with permission and a fresh code decide', async () => {
    const o = await order();
    await giveBack(o, at(20));
    const r = (await get(o)).return!.id;
    await expect(returns.decideReturn(sql, config, kim, r, { decision: 'approve', note: 'me' })).rejects.toThrow(/permission/);
    await expect(returns.decideReturn(sql, config, { ...admin, mfaAt: new Date(0) }, r, { decision: 'approve', note: 'x' })).rejects.toThrow(/step-up/);
  });
  it('Stripe is down: nothing is logged, so asking again works', async () => {
    const { o } = await byCard();
    fake.failNext(/GET \/v1\/payment_intents/, 500, 5);
    await expect(giveBack(o, at(9))).rejects.toThrow(/could not look up/);
    fake.failures.length = 0;
    expect((await get(o)).return).toBeNull();
    await giveBack(o, at(9));
  });
});

describe('spending credit', () => {
  it('is used first on an invoice, which shows it', async () => {
    await credit();
    const o = await order({ quantity: 1 });
    expect(await get(o)).toMatchObject({ state: 'delivered', credit: TOTAL, owed: 0 });
    expect(await account()).toMatchObject({ credit: 0, owed: 0 });
    const inv = await getInvoice(sql, (await get(o)).invoice_id!);
    expect(inv.snapshot).toMatchObject({ total: TOTAL, tax: 7000, credit: TOTAL });
    expect(new TextDecoder('latin1').decode(renderInvoicePdf(config, inv))).toMatch(/PAID/);
  });
  it('covers all of a card order without Stripe, or part of it', async () => {
    await credit();
    const sessions = fake.sessions.size;
    const small = await order({ sku: 'small', unitAmount: 700, payment: 'card' });
    expect(await get(small)).toMatchObject({ state: 'delivered', credit: 770, pay_url: null });
    expect(fake.sessions.size).toBe(sessions);
    expect((await account()).credit).toBe(TOTAL - 770);
    // 762.30 credit against 770.00: Stripe refuses tiny charges, so at least 10.00 stays on the card.
    const { o, charge } = await byCard();
    expect(await get(o)).toMatchObject({ state: 'delivered', credit: TOTAL - 1000 });
    expect(charge.amount).toBe(1000);
    expect((await getInvoice(sql, (await get(o)).invoice_id!)).snapshot).toMatchObject({ total: TOTAL, tax: 7000, credit: TOTAL - 1000 });
    expect((await account()).credit).toBe(230);
    // Returned in time: each part goes back where it came from.
    await giveBack(o);
    expect((await get(o)).return).toMatchObject({ refund: 1000, credit: TOTAL - 1000 });
    expect((await account()).credit).toBe(TOTAL - 770);
  });
  it('comes back when the order is cancelled or its payment page expires', async () => {
    await credit();
    const big = { quantity: 1, payment: 'card' as const };
    await accounts.payOutCredit(sql, admin, id, { amount: 40000, reference: 'BANK-OUT' }, false);
    const a = await order(big);
    expect((await account()).credit).toBe(0);
    await orders.cancelOrder(sql, config, stripe, kim, id, a);
    expect((await account()).credit).toBe(37000);
    const b = await order(big);
    expect((await account()).credit).toBe(0);
    fake.sessions.get(await sessionOf(b))!.status = 'expired';
    await hook('checkout.session.expired', fake.publicSession(await sessionOf(b)));
    expect((await account()).credit).toBe(37000);
  });
  it('orders placed at once never spend it twice', async () => {
    await credit();
    const made = await Promise.all(Array.from({ length: 5 }, () => order()));
    const used = await Promise.all(made.map((o) => get(o).then((v) => v.credit)));
    expect(used.reduce((a, b) => a + b, 0)).toBe(TOTAL);
    expect((await account()).credit).toBe(0);
  });
  it('paid out by bank: never more than there is, and it keeps the currency fixed', async () => {
    await credit();
    await accounts.setTerms(sql, admin, id, { termsDays: 0, creditLimit: null });
    await expect(updatePartner(sql, admin, id, { currency: 'usd' })).rejects.toThrow(/credit/);
    await expect(accounts.payOutCredit(sql, admin, id, { amount: TOTAL + 1, reference: 'X' }, false)).rejects.toThrow(/Only 770\.00 AUD/);
    const r = await Promise.allSettled([1, 2].map((i) => accounts.payOutCredit(sql, admin, id, { amount: TOTAL, reference: `OUT-${i}` }, false)));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((await account()).credit).toBe(0);
    await expect(accounts.payOutCredit(sql, kim, id, { amount: 1, reference: 'X' }, false)).rejects.toThrow(/permission/);
  });
  it('a refund made by staff in Stripe also gives the credit back, once', async () => {
    await credit();
    await accounts.payOutCredit(sql, admin, id, { amount: 40000, reference: 'OUT' }, false);
    const { o, charge } = await byCard();
    expect((await get(o)).credit).toBe(37000);
    Object.assign(charge, { amount_refunded: charge.amount, refunded: true });
    await hook('charge.refunded', charge);
    await hook('charge.refunded', charge);
    expect((await account()).credit).toBe(37000);
    expect((await listInvoices(sql, id))[0]).toMatchObject({ kind: 'refund', total: TOTAL });
    expect(await licence(o)).toBe('revoked');
  });
  it('credit from test orders is never spent on live ones', async () => {
    await credit();
    expect((await accounts.accountSummary(sql, config, kim, id, true)).credit).toBe(0);
  });
});

describe('pages', () => {
  it('the reseller returns an order, and staff decide a late one', async () => {
    const o = await order(), late = await order();
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    const p = `/portal/partner/${id}/orders`;
    expect(await (await c.request(`${p}/${o}`)).text()).toMatch(/Return this order[\s\S]*everything back/);
    expect(await submit(c, `${p}/${o}`, `${p}/${o}/return`, { reason: 'No fit' })).not.toMatch(/ok=/);
    expect(await submit(c, `${p}/${o}`, `${p}/${o}/return`, { reason: 'No fit', removed: 'on' })).toMatch(/ok=/);
    expect(await (await c.request(`${p}/${o}`)).text()).toMatch(/770\.00 AUD comes off what you owe/);
    await sql`UPDATE partner_orders SET delivered_at = now() - interval '10 days' WHERE id = ${late}`;
    expect(await (await c.request(`${p}/${late}`)).text()).toMatch(/account credit/);
    await submit(c, `${p}/${late}`, `${p}/${late}/return`, { reason: 'Late', removed: 'on' });
    const s = await signInStaff(env, sql, config), page = `/admin/partners/${id}`;
    const html = await (await s.request(page)).text();
    expect(html).toMatch(/Returns<\/h2>[\s\S]*Late[\s\S]*comes off what they owe/);
    const r = /partner-returns\/(prr_[^/"]+)/.exec(html)![1]!;
    expect(await submit(s, page, `/admin/partner-returns/${r}`, { partnerId: id, decision: 'approve', note: 'Fine' })).toMatch(/Return approved/);
    expect((await get(late)).state).toBe('refunded');
    expect((await get(late)).owed).toBe(0);
  });
});

describe('money that moves twice', () => {
  const alerts = async (kind: string) => sql<{ action: string }[]>`SELECT action FROM operator_alerts WHERE kind = ${kind} ORDER BY created_at DESC`;
  /** A late return of a card order, approved: 756.22 or so of credit. */
  async function lateCard() { const c = await byCard(); await giveBack(c.o, at(8)); await decide(c.o, 'approve'); const given = (await get(c.o)).return!.credit; expect((await account()).credit).toBe(given); return { ...c, given }; }
  const refunded = (charge: Record<string, unknown>, total: number) => { Object.assign(charge, { amount_refunded: total, refunded: total >= (charge.amount as number) }); return hook('charge.refunded', charge); };
  const dispute = (charge: Record<string, unknown>, status: string, type: string, amount: unknown = charge.amount, no = '') => {
    const d = { id: `dp_${charge.id}${no}`, amount, charge: charge.id, payment_intent: charge.payment_intent, status, reason: 'general', evidence_details: null };
    fake.disputes.set(d.id, d); return hook(type, d);
  };
  it('a card refund on top of credit takes the credit back, once, and tells staff', async () => {
    const { charge, given } = await lateCard();
    expect(await refunded(charge, 10000)).toMatch(/credit/);
    expect((await account()).credit).toBe(given - 10000);
    await refunded(charge, TOTAL); await hook('charge.refunded', charge);
    expect((await account()).credit).toBe(0);
    expect((await alerts('refund_after_return'))[0]!.action).toContain('refunded');
  });
  it('credit that was already spent leaves the account below zero, and new credit fills that first', async () => {
    const { charge, given } = await lateCard();
    await order(); // spends all of it
    expect((await account()).credit).toBe(0);
    await refunded(charge, TOTAL);
    expect((await account()).credit).toBe(-given);
    const next = await order({ sku: 'small', unitAmount: 700 }); // never a negative credit on an order
    expect((await get(next)).credit).toBe(0);
  });
  it('a chargeback after a return takes the credit back only when the bank decides against us', async () => {
    const { charge, given } = await lateCard();
    await dispute(charge, 'needs_response', 'charge.dispute.created');
    expect((await account()).credit).toBe(given);
    expect((await alerts('dispute_opened'))[0]!.action).toMatch(/account credit/);
    await dispute(charge, 'lost', 'charge.dispute.closed'); await hook('charge.dispute.closed', fake.disputes.get(`dp_${charge.id}`)!);
    expect((await account()).credit).toBe(0);
  });
  it('losing part of a payment takes back that part, for each dispute once', async () => {
    const { charge, given } = await lateCard();
    await dispute(charge, 'lost', 'charge.dispute.closed', 5000); await dispute(charge, 'lost', 'charge.dispute.closed', 5000);
    expect((await account()).credit).toBe(given - 5000);
    await dispute(charge, 'lost', 'charge.dispute.closed', 7000, 'b');
    expect((await account()).credit).toBe(given - 12000);
  });
  it('credit given back by an expired payment page stays given back when that payment arrives late', async () => {
    await credit(); await accounts.payOutCredit(sql, admin, id, { amount: 40000, reference: 'PART' }, false);
    const o = await order({ payment: 'card' }), used = (await get(o)).credit, s = await sessionOf(o);
    expect(used).toBeGreaterThan(0);
    fake.sessions.get(s)!.status = 'expired'; await hook('checkout.session.expired', fake.publicSession(s));
    expect((await account()).credit).toBe(TOTAL - 40000);
    await accounts.payOutCredit(sql, admin, id, { amount: TOTAL - 40000, reference: 'THE REST' }, false);
    fake.completeSession(s, { email: kim.label });
    for (let i = 0; i < 2; i++) expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/held|credit was already released/);
    expect((await account()).credit).toBe(0);
    expect((await get(o)).licence_ids).toEqual([]);
  });
  /** An order with credit whose card payment arrives after its payment page expired. The credit was spent elsewhere. */
  async function lateHeld(cancel = false) {
    await credit(); await accounts.payOutCredit(sql, admin, id, { amount: TOTAL - 5000, reference: `KEEP 50 ${++n}` }, false);
    const o = await order({ payment: 'card' }), s = await sessionOf(o);
    expect((await get(o)).credit).toBe(5000);
    if (cancel) { await orders.cancelOrder(sql, config, stripe, kim, id, o); }
    else { fake.sessions.get(s)!.status = 'expired'; await hook('checkout.session.expired', fake.publicSession(s)); }
    expect((await account()).credit).toBe(5000);
    fake.completeSession(s, { email: kim.label });
    expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^held/);
    return { o, s, charge: fake.charges.get(`ch_for_${fake.sessions.get(s)!.payment_intent}`)! };
  }
  const trail = async (o: string) => (await sql<{ action: string }[]>`SELECT action FROM audit_events WHERE resource_id = ${o} AND (action LIKE 'partner.credit_%' OR action LIKE 'partner.held_%') ORDER BY id`).map((r) => r.action);
  const collect = (o: string, amount = 5000, reference = `EFT ${++n}`) => collectHeldOrder(sql, config, stripe, admin, o, { amount, reference });

  it('every step of a credit reservation is in the audit history', async () => {
    const some = async () => { await credit(); await accounts.payOutCredit(sql, admin, id, { amount: TOTAL - 5000, reference: `KEEP 50 ${++n}` }, false); };
    await some();
    const used = await order({ payment: 'card' }), s = await sessionOf(used);
    fake.completeSession(s, { email: kim.label });
    for (let i = 0; i < 2; i++) await hook('checkout.session.completed', fake.publicSession(s));
    expect(await trail(used)).toEqual(['partner.credit_reserved', 'partner.credit_consumed']);
    expect((await account()).credit).toBe(0);
    await some();
    const left = await order({ payment: 'card' });
    await orders.cancelOrder(sql, config, stripe, kim, id, left);
    expect(await trail(left)).toEqual(['partner.credit_reserved', 'partner.credit_released']);
    await accounts.setTerms(sql, admin, id, { termsDays: 30, creditLimit: null });
    const invoiced = await order();
    await orders.cancelOrder(sql, config, stripe, kim, id, invoiced);
    expect(await trail(invoiced)).toEqual(['partner.credit_reserved', 'partner.credit_released']);
    expect((await account()).credit).toBe(5000);
  });
  it('a late payment is held even when enough credit is there, until staff collect the rest', async () => {
    const { o, s } = await lateHeld();
    for (let i = 0; i < 2; i++) expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^held/);
    expect(await get(o)).toMatchObject({ state: 'checking', licence_ids: [] });
    expect((await sql`SELECT 1 FROM audit_events WHERE action = 'partner.held_payment' AND resource_id = ${o}`).length).toBe(1);
    expect((await lastEmail(sql, config, 'operator_alert'))!.vars.action).toMatch(/50\.00 AUD/);
    await expect(collect(o, 4999)).rejects.toThrow(/exactly 50\.00 AUD/);
    await expect(collectHeldOrder(sql, config, stripe, { ...admin, mfaAt: null } as Actor, o, { amount: 5000, reference: 'X' })).rejects.toThrow();
    const both = await Promise.allSettled([collect(o), collect(o)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const v = await get(o);
    expect(v).toMatchObject({ state: 'delivered' }); expect(v.licence_ids).toHaveLength(1);
    expect((await account()).credit).toBe(5000); // never taken again
    expect(await trail(o)).toEqual(['partner.credit_reserved', 'partner.credit_released', 'partner.held_payment', 'partner.held_collected']);
    expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^duplicate/);
    expect((await get(o)).licence_ids).toHaveLength(1);
    const paid = (await accounts.staffAccount(sql, admin, id, false)).entries.find((e) => e.order_id === o && e.kind === 'payment')!;
    await expect(accounts.correctPayment(sql, admin, paid.id, 'Bounced')).rejects.toThrow(/licence/);
  });
  it('an order cancelled before its payment arrived can be refunded or completed too', async () => {
    const { o, charge } = await lateHeld(true);
    Object.assign(charge, { amount_refunded: 100 });
    await expect(collect(o)).rejects.toThrow(/refunded or disputed/);
    Object.assign(charge, { amount_refunded: charge.amount, refunded: true });
    expect(await hook('charge.refunded', charge)).toMatch(/refunded/);
    expect((await trail(o)).at(-1)).toBe('partner.held_refunded');
    await expect(collect(o)).rejects.toThrow(/not waiting/);
    expect((await account()).credit).toBe(5000);
    const again = await lateHeld(true);
    await collect(again.o);
    expect((await get(again.o)).licence_ids).toHaveLength(1);
  });
  it('the database itself refuses to reuse released credit or deliver what is not fully paid', async () => {
    const { o } = await lateHeld();
    await expect(sql`UPDATE partner_orders SET credit_released_at = NULL WHERE id = ${o}`).rejects.toThrow(/released/);
    const p = await credit().then(() => sql<{ id: string }[]>`SELECT purchase_id AS id FROM partner_orders WHERE partner_id = ${id} AND purchase_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`);
    await expect(sql`UPDATE partner_orders SET status = 'delivered', delivered_at = now(), purchase_id = ${p[0]!.id} WHERE id = ${o}`).rejects.toThrow(/not fully paid/);
  });
  it('a payment held because it does not match the order cannot be completed this way', async () => {
    await credit(); await accounts.payOutCredit(sql, admin, id, { amount: TOTAL - 5000, reference: `KEEP 50 ${++n}` }, false);
    const o = await order({ payment: 'card' }), s = await sessionOf(o);
    fake.sessions.get(s)!.status = 'expired'; await hook('checkout.session.expired', fake.publicSession(s));
    fake.completeSession(s, { email: kim.label }); fake.sessions.get(s)!.currency = 'usd';
    expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/currency differs/);
    expect(await orders.heldOrders(sql, admin, id, false)).toEqual([]);
    await expect(collect(o)).rejects.toThrow(/not waiting/);
  });
  it('staff complete a held order on the partner page', async () => {
    const { o } = await lateHeld(), s = await signInStaff(env, sql, config), page = `/admin/partners/${id}`;
    expect(await (await s.request(page)).text()).toContain('Payments on hold');
    expect(await submit(s, page, `/admin/partner-orders/${o}/collect`, { partnerId: id, currency: 'aud', amount: '50.00', reference: 'EFT PAGE' })).toMatch(/Licence issued/);
    expect((await get(o)).state).toBe('delivered');
    expect(await (await s.request(page)).text()).not.toContain('Payments on hold');
  });
  it('an account that stopped reselling cannot gain debt, and can always go back', async () => {
    const o = await order(); await accounts.recordPayment(sql, config, admin, o, { amount: TOTAL, reference: 'PAID' });
    const e = (await accounts.staffAccount(sql, admin, id, false)).entries.find((x) => x.kind === 'payment')!;
    await accounts.setTerms(sql, admin, id, { termsDays: 0, creditLimit: null });
    const late = await byCard(); await giveBack(late.o, at(8));
    await expect(updatePartner(sql, admin, id, { kind: 'sales' })).rejects.toThrow(/return/);
    await decide(late.o, 'decline');
    await updatePartner(sql, admin, id, { kind: 'sales' });
    await expect(accounts.correctPayment(sql, admin, e.id, 'Bounced')).rejects.toThrow(/reseller/);
    await updatePartner(sql, admin, id, { kind: 'reseller' });
    expect((await accounts.correctPayment(sql, admin, e.id, 'Bounced')).owed).toBe(TOTAL);
  });
  it('a payment that arrives after a partner stopped reselling is delivered, but renewals are with us', async () => {
    await accounts.setTerms(sql, admin, id, { termsDays: 0, creditLimit: null });
    const o = await order({ payment: 'card' }), s = await sessionOf(o);
    await updatePartner(sql, admin, id, { kind: 'sales' });
    fake.completeSession(s, { email: kim.label });
    expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^fulfilled/);
    const [e] = await sql`SELECT e.supplied_by, e.support_by, e.renewal_by FROM entitlements e JOIN purchase_lines pl ON pl.id = e.purchase_line_id JOIN partner_orders o ON o.purchase_id = pl.purchase_id WHERE o.id = ${o}`;
    expect(e).toEqual({ supplied_by: id, support_by: id, renewal_by: null });
  });
  it('a late return needs the customer once it chose someone else to help', async () => {
    const { o } = await byCard(); await giveBack(o, at(8));
    const l = (await get(o)).licence_ids[0]!;
    await sql`UPDATE entitlements SET support_by = NULL WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${l})`;
    expect(await decide(o, 'approve')).toEqual({ status: 'customer' });
    expect(await licence(o)).toBe('active');
  });
  it('staff still see the account of a partner that stopped reselling', async () => {
    await accounts.setTerms(sql, admin, id, { termsDays: 0, creditLimit: null });
    const { o } = await byCard();
    await updatePartner(sql, admin, id, { kind: 'sales' });
    await approvedPartner(sql, 'Publishes the sales agreement', kim, 'sales');
    await sql`INSERT INTO partner_agreement_acceptances (partner_id, agreement_id, accepted_by, accepted_email, accepted_name) VALUES (${id}, current_partner_agreement('sales'), ${kim.id}, ${kim.label}, 'Kim')`;
    await giveBack(o, at(8));
    const s = await signInStaff(env, sql, config), page = `/admin/partners/${id}`, html = await (await s.request(page)).text(), r = (await get(o)).return!.id;
    expect(html).toContain('Returns</h2>'); expect(html).not.toContain('Save terms');
    expect(await submit(s, page, `/admin/partner-returns/${r}`, { partnerId: id, decision: 'approve', note: 'Fine' })).toMatch(/Return approved/);
    expect(await (await s.request(page)).text()).toContain('Pay it to their bank instead');
    const never = await approvedPartner(sql, 'Never Sold', kim, 'referral');
    expect(await (await s.request(`/admin/partners/${never}`)).text()).not.toContain('Payment terms');
  });
  it('an ordinary return within 7 days raises nothing', async () => {
    const before = (await alerts('refund_after_return')).length, { o } = await byCard();
    await giveBack(o); await jobs();
    expect(await alerts('refund_after_return')).toHaveLength(before);
  });
  it('credit stays in the currency it was given in', async () => {
    await accounts.setTerms(sql, admin, id, { termsDays: 0, creditLimit: null });
    const { o } = await byCard();
    await updatePartner(sql, admin, id, { currency: 'usd' });
    await giveBack(o, at(8)); await decide(o, 'approve');
    const a = await account();
    expect(a).toMatchObject({ currency: 'usd', credit: 0, otherCredit: [{ currency: 'aud', balance: expect.any(Number) }] });
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    expect(await (await c.request(`/portal/partner/${id}/orders`)).text()).toMatch(/You also have [\d.,]+ AUD of credit/);
    await updatePartner(sql, admin, id, { currency: 'aud' }); // back again, to use it
    expect((await account()).credit).toBe(a.otherCredit[0]!.balance);
  });
  it('a payout is recorded once, and can be taken back once', async () => {
    await credit();
    const out = () => accounts.payOutCredit(sql, admin, id, { amount: 20000, reference: 'BANK OUT' }, false);
    expect((await Promise.allSettled([out(), out()])).map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await account()).credit).toBe(TOTAL - 20000);
    const s = await signInStaff(env, sql, config), page = `/admin/partners/${id}`;
    const e = (await accounts.staffAccount(sql, admin, id, false)).entries.find((x) => x.kind === 'credit_paid')!;
    expect(await submit(s, page, `/admin/partner-payments/${e.id}/correct`, { partnerId: id, reason: 'Never sent' })).toMatch(/ok=|msg=/);
    expect((await account()).credit).toBe(TOTAL);
    await expect(accounts.correctPayment(sql, admin, e.id, 'Again')).rejects.toThrow(/already taken back/);
    await out(); // the same reference may now be used for the real one
    expect((await account()).credit).toBe(TOTAL - 20000);
  });
  it('the card refund is audited', async () => {
    const { o } = await byCard(); await giveBack(o); await jobs();
    expect(await sql`SELECT 1 FROM audit_events WHERE action = 'partner.card_refunded' AND resource_id = ${o}`).toHaveLength(1);
  });
});
