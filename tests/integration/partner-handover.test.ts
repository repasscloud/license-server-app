// Leaving and transfers (#119): a reseller leaves without breaking its customers, and the customer moves support and renewals separately.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import { retryDeadlock, type Sql } from '../../src/db/client.ts';
import { dailyTick } from '../../src/jobs/runner.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import type { Actor } from '../../src/services/actor.ts';
import { listCustomerEntitlements } from '../../src/services/customers.ts';
import { grantEntitlements, replaceLicense } from '../../src/services/entitlements.ts';
import * as grants from '../../src/services/grants.ts';
import * as handover from '../../src/services/handover.ts';
import { revokeEntitlement, unrevokeEntitlement } from '../../src/services/licensing.ts';
import { listInvoices } from '../../src/services/invoices.ts';
import * as accounts from '../../src/services/partner-accounts.ts';
import * as orders from '../../src/services/partner-orders.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { answerReturn, decideReturn, lapseReturns, requestReturn, returnsToAnswer } from '../../src/services/partner-returns.ts';
import { decidePartner, updatePartner } from '../../src/services/partners.ts';
import { partnerCustomer, partnerCustomers } from '../../src/services/workspaces.ts';
import { freshDatabase } from '../helpers/db.ts';
import { seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, pricedOffer, relate, signIn, signInStaff, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, stripe: StripeClient;
let kim: Actor, bo: Actor, hana: Actor, A: string, B: string, health: string, n = 0;
let one: string, two: string, direct: string, orderId: string;
const admin = superActor(), PRICE = 70000;

const buy = async (who: Actor, partner: string, customer = health, sku = 'server') => {
  const r = await orders.placeOrder(sql, config, stripe, who, partner, { customerId: customer, sku, unitAmount: PRICE, quantity: 1, payment: 'terms', idempotencyKey: `handover-order-${++n}` });
  return { ...r, licence: (await orders.getOrder(sql, config, who, partner, r.orderId)).licence_ids[0]! };
};
const list = () => listCustomerEntitlements(sql, health);
const lic = async (id: string) => (await list()).find((l) => l.license_id === id)!;
const sees = async (who: Actor, partner: string) => (await partnerCustomer(sql, config, who, partner, health)).licences.map((l) => l.license_id).sort();
const move = (what: 'support' | 'renewals' | 'both', to: string, ids: string[], who = hana) => handover.moveDuty(sql, config, who, health, { duty: what, to, licenseIds: ids, reason: 'New help desk' });

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  stripe = new StripeClient({ secretKey: 'sk_test_none', apiVersion: 'v', baseUrl: 'http://127.0.0.1:1' });
  const cu = await seedServerProduct(sql, config, admin);
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  await pricedOffer(sql, admin, 'yearly', [{ editionPolicyId: cu.editions.business, termType: 'fixed_term', termInterval: 'year', termIntervalCount: 1, concurrentUsersPerUnit: 25 }], 100000);
  await setPartnerRate(sql, admin, { kind: 'reseller', productId: cu.productId, percent: 30 });
  kim = await person(sql, 'kim@a.example'); bo = await person(sql, 'bo@b.example');
});
afterAll(() => drop());
beforeEach(async () => {
  hana = await person(sql, `hana${++n}@health.example`);
  health = await organisation(sql, 'Department of Health', hana);
  A = await approvedPartner(sql, `MSP A ${n}`, kim); B = await approvedPartner(sql, `MSP B ${n}`, bo);
  await sql`UPDATE partners SET support_email = 'help@a.example' WHERE customer_id = ${A}`;
  await sql`UPDATE partners SET support_email = 'help@b.example' WHERE customer_id = ${B}`;
  for (const p of [A, B]) { await relate(sql, p, health); await accounts.setTerms(sql, admin, p, { termsDays: 30, creditLimit: 10_000_000 }); }
  ({ orderId, licence: one } = await buy(kim, A)); ({ licence: two } = await buy(kim, A));
  direct = (await grantEntitlements(sql, config, admin, { customerId: health, offerSku: 'server', reason: 'direct' })).entitlements[0]!.licenseId;
});

describe('moving a duty', () => {
  it('support moves one licence: B can help, A cannot, and history stays', async () => {
    expect(await sees(kim, A)).toEqual([one, two].sort());
    expect(await sees(bo, B)).toEqual([]);
    await move('support', B, [one]);
    expect(await sees(kim, A)).toEqual([two]);
    expect(await sees(bo, B)).toEqual([one]);
    expect(await lic(one)).toMatchObject({ status: 'active', supplied_by: A, support_email: 'help@b.example', renewal_by: A });
    expect(await lic(two)).toMatchObject({ supplied_by: A, support_email: 'help@a.example' });
    expect(await lic(direct)).toMatchObject({ supplied_by: null, support_email: null });
    // A's order, invoice and what it owes are untouched.
    expect(await orders.getOrder(sql, config, kim, A, orderId)).toMatchObject({ state: 'delivered', owed: 77000, licence_ids: [one] });
    expect(await listInvoices(sql, B)).toEqual([]);
    expect(await handover.handoverHistory(sql, hana, health)).toMatchObject([{ license_id: one, duty: 'support', from_name: expect.stringMatching(/^MSP A/), to_name: expect.stringMatching(/^MSP B/), reason: 'New help desk', actor: hana.label }]);
    expect((await lastEmail(sql, config, 'licence_handover'))!.vars.duty).toMatch(/support/);
    expect((await sql`SELECT 1 FROM audit_events WHERE action = 'licence.support_moved' AND resource_id = ${health}`)).toHaveLength(1);
  });
  it('renewals move on their own, to any partner, and give no access', async () => {
    await move('renewals', B, [one]);
    expect(await lic(one)).toMatchObject({ renewal_by: B, support_email: 'help@a.example' });
    expect(await sees(bo, B)).toEqual([]);
    const sales = await approvedPartner(sql, 'Sales', bo, 'sales');
    await relate(sql, sales, health);
    await move('both', sales, [one]);
    expect(await lic(one)).toMatchObject({ supplied_by: A, support_by: sales, renewal_by: sales, renewal_name: 'RePass Cloud, through Sales' });
    expect(await lastEmail(sql, config, 'licence_handover')).toMatchObject({ vars: { duty: 'support and renewals', count: 'one licence' } });
    await move('renewals', 'direct', [one]);
    expect(await lic(one)).toMatchObject({ renewal_by: null });
  });
  it('is decided by the customer, with a fresh code, for its own licences and partners', async () => {
    await expect(move('support', B, [one], kim)).rejects.toThrow(/not found/i);
    await expect(move('support', B, [one], bo)).rejects.toThrow(/not found/i);
    await expect(move('support', B, [one], { ...hana, mfaAt: null })).rejects.toThrow(/code/);
    await expect(move('support', B, [one], { ...hana, mfaAt: new Date(0) })).rejects.toThrow(/code/);
    const other = await organisation(sql, 'Other', await person(sql, `x${n}@x.example`));
    await expect(handover.moveDuty(sql, config, hana, other, { duty: 'support', to: B, licenseIds: [one], reason: 'xxx' })).rejects.toThrow(/not found/i);
    const theirs = (await grantEntitlements(sql, config, admin, { customerId: other, offerSku: 'server', reason: 'theirs' })).entitlements[0]!.licenseId;
    await expect(move('support', B, [one, theirs])).rejects.toThrow(/not found/i);
    expect(await sees(bo, B)).toEqual([]); // all or nothing
    const stranger = await approvedPartner(sql, 'Stranger', bo);
    await expect(move('support', stranger, [one])).rejects.toThrow(/not found/i);
    await decidePartner(sql, config, admin, B, { decision: 'suspend', reason: 'Testing' });
    await expect(move('support', B, [one])).rejects.toThrow(/not active/);
  });
  it('a direct licence can get a supporting partner, and a replacement keeps who looks after it', async () => {
    await move('support', B, [direct, one]);
    await move('renewals', 'direct', [one]);
    expect(await sees(bo, B)).toEqual([direct, one].sort());
    const { licenseId } = await replaceLicense(sql, config, admin, one, { offerSku: 'server', quantity: 1, reason: 'more users' });
    expect(await lic(licenseId)).toMatchObject({ supplied_by: A, support_by: B, renewal_by: null });
  });
});

const askReturn = (now = new Date()) => requestReturn(sql, config, stripe, kim, A, orderId, { reason: 'Does not suit them' }, now);
const answer = async (decision: 'approve' | 'decline', who = hana, now = new Date(), removed = true) => {
  const [r] = await sql<{ id: string }[]>`SELECT id FROM partner_returns WHERE order_id = ${orderId} ORDER BY requested_at DESC, id DESC LIMIT 1`;
  return answerReturn(sql, config, who, health, r!.id, { decision, removed }, now);
};
describe('returning a licence that moved', () => {
  const order = () => orders.getOrder(sql, config, kim, A, orderId);
  const owes = async (who: Actor, p: string) => (await accounts.accountSummary(sql, config, who, p, false)).owed;
  const day = (n: number) => new Date(Date.now() + n * 86_400_000);
  const told = async () => (await sql`SELECT 1 FROM email_outbox WHERE template_key = 'return_of_moved_licence'`).length;

  it('the customer agrees: the seller is settled, the licence ends, the current partner is told', async () => {
    await move('both', B, [one]);
    const before = await told();
    expect(await askReturn()).toMatchObject({ done: false, waitsFor: 'customer' });
    expect(await order()).toMatchObject({ state: 'delivered', return: { status: 'customer' } });
    expect(await lic(one)).toMatchObject({ status: 'active' });
    expect(await owes(kim, A)).toBe(154000);
    const mail = await lastEmail(sql, config, 'return_approval');
    expect(mail).toMatchObject({ to: hana.label, vars: { licenceIds: one, reason: 'Does not suit them' } });
    expect(JSON.stringify(mail)).not.toMatch(/770|AUD/); // never the reseller's price
    expect(await told()).toBe(before + 1);
    expect(await lastEmail(sql, config, 'return_of_moved_licence')).toMatchObject({ to: bo.label });
    expect(JSON.stringify(await lastEmail(sql, config, 'return_of_moved_licence'))).not.toMatch(/MSP A|770/);
    await expect(askReturn()).rejects.toThrow(/customer has not answered/);
    await expect(answer('approve', bo)).rejects.toThrow(/not found/i);
    await expect(answer('approve', kim)).rejects.toThrow(/not found/i);
    await expect(answer('approve', { ...hana, mfaAt: null })).rejects.toThrow(/authenticator/);
    await expect(answer('approve', hana, new Date(), false)).rejects.toThrow(/removed/);
    const both = await Promise.allSettled([answer('approve'), answer('approve')]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await lic(one)).toMatchObject({ status: 'revoked' }); expect(await lic(two)).toMatchObject({ status: 'active' });
    expect(await owes(kim, A)).toBe(77000); expect(await owes(bo, B)).toBe(0);
    expect(await told()).toBe(before + 2);
    const trail = (await sql<{ action: string }[]>`SELECT action FROM audit_events WHERE resource_id = ${orderId} AND action LIKE 'partner.return_%' ORDER BY id`).map((r) => r.action);
    expect(trail).toEqual(['partner.return_requested', 'partner.return_customer_asked', 'partner.return_customer_approved', 'partner.return_approved']);
  });
  it('the customer declines, or does not answer: nothing changes, and the seller may ask again', async () => {
    await move('support', B, [one]);
    await askReturn();
    await answer('decline', { ...hana, mfaAt: null });
    expect(await order()).toMatchObject({ return: { status: 'declined' } });
    await askReturn();
    await expect(answer('approve', hana, day(15))).rejects.toThrow(/14 days/);
    expect(await lapseReturns(sql, config, day(13))).toBe(0);
    expect(await lapseReturns(sql, config, day(15))).toBe(1);
    expect(await order()).toMatchObject({ return: { status: 'declined', note: expect.stringContaining('did not answer') } });
    expect(await lic(one)).toMatchObject({ status: 'active' }); expect(await owes(kim, A)).toBe(154000);
    expect((await sql`SELECT 1 FROM audit_events WHERE action = 'partner.return_lapsed' AND resource_id = ${orderId}`)).toHaveLength(1);
    expect(await askReturn()).toMatchObject({ waitsFor: 'customer' });
  });
  it('after 7 days the customer agrees first, then staff decide as usual', async () => {
    await move('both', B, [one]);
    expect(await askReturn(day(8))).toMatchObject({ waitsFor: 'customer' });
    const id = (await order()).return!.id;
    await expect(decideReturn(sql, config, admin, id, { decision: 'approve', note: 'OK' })).rejects.toThrow(/customer/);
    await answer('approve', hana, day(9));
    expect(await order()).toMatchObject({ return: { status: 'requested' } });
    expect(await lic(one)).toMatchObject({ status: 'active' });
    expect(await decideReturn(sql, config, admin, id, { decision: 'approve', note: 'OK' }, day(9))).toEqual({ status: 'done' });
    expect(await lic(one)).toMatchObject({ status: 'revoked' });
  });
  it('a late return that was already waiting for staff goes to the customer once the licence moves', async () => {
    await requestReturn(sql, config, stripe, kim, A, orderId, { reason: 'x', removed: true }, day(8));
    await move('both', B, [one]);
    const id = (await order()).return!.id;
    expect(await decideReturn(sql, config, admin, id, { decision: 'approve', note: 'OK' })).toEqual({ status: 'customer' });
    expect(await lic(one)).toMatchObject({ status: 'active' });
    await answer('approve');
    expect(await decideReturn(sql, config, admin, id, { decision: 'approve', note: 'OK' })).toEqual({ status: 'done' });
  });
  it('a seller whose customer left can still ask; without a move it must confirm the files are gone', async () => {
    await expect(askReturn()).rejects.toThrow(/removed/);
    const [r] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    await handover.endRelationship(sql, config, hana, { relationshipId: r!.id, customerId: health }, 'Moving on');
    expect(await askReturn()).toMatchObject({ waitsFor: 'customer' });
    await answer('approve');
    expect(await owes(kim, A)).toBe(77000);
  });
  it('moving only the renewals to us also means the customer must agree', async () => {
    await move('renewals', 'direct', [one]);
    expect(await askReturn()).toMatchObject({ done: false, waitsFor: 'customer' });
    expect(await lic(one)).toMatchObject({ status: 'active' });
  });
  it('a seller that stopped reselling can still return; a move by the customer before that still counts', async () => {
    const second = (await sql<{ id: string }[]>`SELECT id FROM partner_orders WHERE partner_id = ${A} AND id <> ${orderId}`)[0]!.id;
    await move('renewals', B, [one]);
    for (const p of [A, B]) await sql.begin((tx) => handover.returnRenewals(tx, admin, p)); // what a change of kind does
    for (const l of [one, two]) expect(await lic(l)).toMatchObject({ support_by: A, renewal_by: null });
    expect(await askReturn()).toMatchObject({ waitsFor: 'customer' });
    expect(await requestReturn(sql, config, stripe, kim, A, second, { reason: 'x', removed: true })).toMatchObject({ done: true });
  });
  it('each partner is told only about the licences it looks after', async () => {
    // Put a second licence on the same order, looked after by someone else.
    const C = await approvedPartner(sql, 'MSP C', await person(sql, `cy${n}@c.example`)); await relate(sql, C, health);
    await sql`ALTER TABLE entitlements DISABLE TRIGGER USER`;
    await sql`UPDATE entitlements SET component_id = NULL, purchase_line_id = (SELECT e.purchase_line_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${one}) WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${two})`;
    await sql`ALTER TABLE entitlements ENABLE TRIGGER USER`;
    await move('both', B, [one]); await move('both', C, [two]);
    await sql`DELETE FROM email_outbox WHERE template_key = 'return_of_moved_licence'`;
    await askReturn();
    const last = (await lastEmail(sql, config, 'return_of_moved_licence'))!;
    expect(last.vars.licenceIds).toBe(last.to === bo.label ? one : two);
    expect(await told()).toBe(2);
  });
  it('no return once the term has ended, and never of the next term that another partner sold', async () => {
    await move('both', B, [one]);
    const next = (await buy(bo, B)).licence;
    await askReturn();
    await answer('approve');
    expect(await lic(next)).toMatchObject({ status: 'active', supplied_by: B });
    await expect(requestReturn(sql, config, stripe, kim, A, (await sql<{ id: string }[]>`SELECT id FROM partner_orders WHERE partner_id = ${B}`)[0]!.id, { reason: 'x', removed: true })).rejects.toThrow(/not found/i);
    const other = await buy(kim, A, health, 'yearly');
    await sql`UPDATE entitlements SET expires_at = now() - interval '1 day' WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${other.licence})`;
    await expect(requestReturn(sql, config, stripe, kim, A, other.orderId, { reason: 'x', removed: true })).rejects.toThrow(/term has ended/);
  });
  it('through the pages', async () => {
    await move('both', B, [one]);
    const { c: k } = await signIn(env, sql, config, kim.label, { mfa: true }), { c: h } = await signIn(env, sql, config, hana.label, { mfa: true }), page = `/portal/partner/${A}/orders/${orderId}`;
    expect(await submit(k, page, `${page}/return`, { reason: 'Wrong size' })).toMatch(/customer/i);
    expect(await (await k.request(page)).text()).toContain('Waiting for the customer');
    const html = await (await h.request('/portal/access')).text();
    expect(html).toContain('Wrong size'); expect(html).not.toContain('770.00');
    const id = (await order()).return!.id;
    expect(await submit(h, '/portal/access', `/portal/access/${health}/returns/${id}`, { decision: 'approve', removed: 'on' })).toMatch(/licence has ended/i);
    expect(await lic(one)).toMatchObject({ status: 'revoked' });
  });
});

describe('leaving', () => {
  it('ending a reseller stops it, keeps every licence, and touches nobody else', async () => {
    await buy(bo, B);
    await grants.requestAccess(sql, config, kim, A, health, { scope: 'organisation', level: 'manage', reason: 'Everything' });
    const [g] = await sql<{ id: string }[]>`SELECT id FROM access_grants WHERE partner_id = ${A}`;
    await grants.approveAccess(sql, config, hana, g!.id, { scope: 'organisation', level: 'manage' });
    const before = (await list()).map((l) => [l.license_id, l.status, l.supplied_by]);
    await expect(decidePartner(sql, config, { ...admin, mfaAt: new Date(0) }, A, { decision: 'terminate', reason: 'Contract ended' })).rejects.toThrow(/step-up/);
    await decidePartner(sql, config, admin, A, { decision: 'terminate', reason: 'Contract ended' });
    expect((await list()).map((l) => [l.license_id, l.status, l.supplied_by])).toEqual(before);
    expect(await lic(one)).toMatchObject({ support_by: null, renewal_by: null, support_email: null });
    expect(await sql`SELECT 1 FROM partner_licence_access WHERE partner_id = ${A}`).toHaveLength(0);
    await expect(partnerCustomers(sql, config, kim, A)).rejects.toThrow(/not active/);
    await expect(buy(kim, A)).rejects.toThrow(/not active/);
    expect(await sql`SELECT status FROM access_grants WHERE partner_id = ${A}`).toMatchObject([{ status: 'revoked' }]);
    expect(await sees(bo, B)).toHaveLength(1);
    await buy(bo, B);
    const told = (await lastEmail(sql, config, 'partner_ended'))!;
    expect(told).toMatchObject({ to: hana.label, vars: { organisationName: 'Department of Health' } });
    expect(JSON.stringify(told)).not.toMatch(/Contract ended/); // the reason stays with staff
    // What it owes stays due and visible.
    expect(await accounts.accountSummary(sql, config, kim, A, false)).toMatchObject({ owed: 154000 });
    await expect(decidePartner(sql, config, admin, A, { decision: 'reinstate', reason: 'Oops' })).rejects.toThrow(/cannot be changed/);
  });
  it('the customer ends it without a code; a suspended reseller can be left too', async () => {
    const [r] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    await decidePartner(sql, config, admin, A, { decision: 'suspend', reason: 'Testing' });
    await expect(handover.endRelationship(sql, config, kim, { relationshipId: r!.id, customerId: health }, 'x')).rejects.toThrow(/not found/i);
    await expect(handover.endRelationship(sql, config, bo, { relationshipId: r!.id, partnerId: B }, 'x')).rejects.toThrow(/not found/i);
    await handover.endRelationship(sql, config, { ...hana, mfaAt: null }, { relationshipId: r!.id, customerId: health }, 'Moving on');
    expect(await lic(one)).toMatchObject({ status: 'active', support_by: null });
    await expect(handover.endRelationship(sql, config, hana, { relationshipId: r!.id, customerId: health }, 'x')).rejects.toThrow(/already ended/);
    // Working together again needs a new invitation, and gives nothing back by itself.
    await decidePartner(sql, config, admin, A, { decision: 'reinstate', reason: 'Testing' });
    await relate(sql, A, health);
    expect(await sees(kim, A)).toEqual([]);
  });
  it('the reseller can end it for one customer', async () => {
    const [r] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    await handover.endRelationship(sql, config, kim, { relationshipId: r!.id, partnerId: A }, 'Not our area');
    await expect(partnerCustomer(sql, config, kim, A, health)).rejects.toThrow(/not found/i);
    expect((await lastEmail(sql, config, 'partner_ended'))!.vars.partnerName).toMatch(/^MSP A/);
  });
  it('while support is suspended, help comes from us', async () => {
    await decidePartner(sql, config, admin, A, { decision: 'suspend', reason: 'Testing' });
    expect(await lic(one)).toMatchObject({ support_by: A, support_email: null });
  });
});

describe('renewals', () => {
  it('the reseller responsible hears a week before a fixed term ends', async () => {
    await move('renewals', B, [one]);
    await sql`ALTER TABLE entitlements DISABLE TRIGGER USER`;
    await sql`UPDATE entitlements SET term_type = 'fixed_term', expires_at = now() + interval '6 days 12 hours' WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${one})`;
    await sql`ALTER TABLE entitlements ENABLE TRIGGER USER`;
    const run = () => dailyTick({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} });
    const mine = () => sql`SELECT 1 FROM email_outbox WHERE template_key = 'partner_renewal_due' AND business_key LIKE ${`%${one}%`}`;
    await run(); await run();
    expect(await mine()).toHaveLength(1);
    expect(await lastEmail(sql, config, 'partner_renewal_due')).toMatchObject({ to: bo.label, vars: { organisationName: 'Department of Health', licenseId: one } });
  });
});

describe('pages', () => {
  it('the customer moves support and ends a partner; staff export who looks after what', async () => {
    const { c } = await signIn(env, sql, config, hana.label, { mfa: true });
    expect(await submit(c, '/portal/access', `/portal/access/${health}/move`, { duty: 'support', to: B, licenseIds: `${one},${two}`, reason: 'New help desk' })).toMatch(/ok=/);
    const portal = await (await c.request('/portal')).text();
    expect(portal).toMatch(/Supplied by MSP A[\s\S]*help@b\.example/);
    expect(await (await c.request('/portal/access')).text()).toMatch(/New help desk/);
    const [r] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    expect(await submit(c, '/portal/access', `/portal/access/${health}/end/${r!.id}`, { reason: 'Done' })).toMatch(/ok=/);
    const s = await signInStaff(env, sql, config);
    const csv = await s.request(`/admin/partners/${A}/licences.csv`);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(await csv.text()).toMatch(new RegExp(`^licence,.*\\r\\n[\\s\\S]*${one},Department of Health,.*MSP A.*MSP B.*`));
  });
});

describe('replaced licences, other kinds and closed organisations', () => {
  const replace = async (l: string) => (await replaceLicense(sql, config, admin, l, { offerSku: 'server', quantity: 1, reason: 'more users' })).licenseId;
  it('after a replacement is moved away, its supplier cannot end it without the customer', async () => {
    const next = await replace(one);
    await move('support', B, [next]);
    expect(await askReturn()).toMatchObject({ done: false, waitsFor: 'customer' });
    expect(await lic(next)).toMatchObject({ status: 'active' });
    // Everyone is told about the licence that would really end, not the one it replaced.
    expect((await lastEmail(sql, config, 'return_approval'))!.vars.licenceIds).toBe(next);
    expect((await lastEmail(sql, config, 'return_of_moved_licence'))!.vars.licenceIds).toBe(next);
    expect((await returnsToAnswer(sql, health))[0]!.licence_ids).toEqual([next]);
    await answer('approve');
    expect(await lic(next)).toMatchObject({ status: 'revoked' });
    expect(await lastEmail(sql, config, 'return_of_moved_licence')).toMatchObject({ vars: { licenceIds: next, result: 'accepted' } });
  });
  it('restoring the old licence keeps what the customer decided', async () => {
    const next = await replace(one);
    await move('support', B, [next]); await move('renewals', 'direct', [next]);
    await revokeEntitlement(sql, admin, next, { reason: 'back to the old one' }); await unrevokeEntitlement(sql, admin, one, 'back to the old one');
    expect(await lic(one)).toMatchObject({ status: 'active', support_by: B, renewal_by: null });
    expect(await sees(kim, A)).not.toContain(one);
    // The email and audit name what the customer chose, not the old licence behind it.
    expect((await lastEmail(sql, config, 'licence_handover'))!.vars.licenceIds).toBe(next);
  });
  it('a partner that stops reselling gives its renewals back', async () => {
    await move('renewals', B, [one]);
    await accounts.setTerms(sql, admin, B, { termsDays: 0, creditLimit: null });
    await updatePartner(sql, admin, B, { kind: 'sales' });
    expect(await lic(one)).toMatchObject({ renewal_by: null });
    expect((await handover.handoverHistory(sql, hana, health))[0]).toMatchObject({ license_id: one, duty: 'renewals', to_name: 'RePass Cloud' });
  });
  it('nothing moves to a partner whose organisation is closed, and customers are not sent there', async () => {
    await move('support', B, [one]);
    await sql`UPDATE customers SET status = 'disabled' WHERE id = ${B}`;
    await expect(move('support', B, [two])).rejects.toThrow(/not active/);
    expect(await lic(one)).toMatchObject({ support_name: null, support_email: null });
  });
  it('ending with A does not undo a move to B that was stored a moment earlier', async () => {
    let go = () => {}; const wait = new Promise<void>((r) => { go = r; });
    // The move is stored but not yet visible when the ending looks for A's licences.
    const moving = sql.begin(async (tx) => { await tx`UPDATE entitlements SET support_by = ${B} WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${one})`; await wait; });
    await new Promise((r) => setTimeout(r, 50));
    const [rel] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    const ending = handover.endRelationship(sql, config, hana, { relationshipId: rel!.id, customerId: health }, 'Done');
    await new Promise((r) => setTimeout(r, 200)); go();
    await Promise.all([moving, ending]);
    expect(await lic(one)).toMatchObject({ support_by: B }); expect(await lic(two)).toMatchObject({ support_by: null });
  });
  /** Replace a licence, but hold back the commit until the other action has started and is waiting. */
  async function whileReplacing(l: string, other: () => Promise<unknown>): Promise<string> {
    let made = () => {}, go = () => {}; const created = new Promise<void>((r) => { made = r; }), gate = new Promise<void>((r) => { go = r; });
    const slow = { begin: (fn: (tx: unknown) => Promise<unknown>) => sql.begin(async (tx) => { const r = await fn(tx); made(); await gate; return r; }) } as unknown as Sql;
    const replacing = replaceLicense(slow, config, admin, l, { offerSku: 'server', quantity: 1, reason: 'more users' });
    await created;
    const acting = other(); await new Promise((r) => setTimeout(r, 200)); go();
    const next = (await replacing).licenseId; await acting;
    return next;
  }
  it('a return ends a replacement that was made at the same moment', async () => {
    const next = await whileReplacing(one, () => requestReturn(sql, config, stripe, kim, A, orderId, { reason: 'x', removed: true }));
    expect(await lic(next)).toMatchObject({ status: 'revoked' });
  });
  it('a move, or the end of a partnership, reaches a replacement that was made at the same moment', async () => {
    const next = await whileReplacing(one, () => move('support', B, [one]));
    expect(await lic(next)).toMatchObject({ support_by: B });
    const [rel] = await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${A} AND customer_id = ${health}`;
    const last = await whileReplacing(two, () => handover.endRelationship(sql, config, hana, { relationshipId: rel!.id, customerId: health }, 'Done'));
    expect(await lic(last)).toMatchObject({ support_by: null, renewal_by: null });
  });
  it('two people locking in opposite order both succeed', async () => {
    let round = 0; const latch = () => { let resolve = () => {}; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }, gate = { a: latch(), b: latch() };
    const run = (first: string, second: string, mine: 'a' | 'b') => retryDeadlock(() => sql.begin(async (tx) => {
      await tx`SELECT 1 FROM partners WHERE customer_id = ${first} FOR UPDATE`; round++;
      gate[mine].resolve(); await gate[mine === 'a' ? 'b' : 'a'].promise;
      await tx`SELECT 1 FROM partners WHERE customer_id = ${second} FOR UPDATE`;
      return mine;
    }));
    expect(await Promise.all([run(A, B, 'a'), run(B, A, 'b')])).toEqual(['a', 'b']);
    expect(round).toBe(3);
  });
});
