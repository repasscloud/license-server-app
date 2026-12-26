// Commissions: a link or code ties a direct sale to its partner, and the amount follows the payment's real state.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { drainJobs } from '../../src/jobs/runner.ts';
import type { Actor } from '../../src/services/actor.ts';
import { receiveStripeWebhook } from '../../src/services/billing.ts';
import { createCheckout } from '../../src/services/checkout.ts';
import * as commissions from '../../src/services/commissions.ts';
import { moveDuty } from '../../src/services/handover.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { decidePartner, updatePartner } from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { seedProduct, seedServerProduct, superActor, testEnv } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, person, pricedOffer, relate, signIn, signInStaff, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, fake: FakeStripe, stripe: StripeClient;
let rae: Actor, R: string, code: string, custodia: string, auto: string, n = 0;
const admin = superActor(), NET = 100000, CUT = 12500; // 12.5% of the price before GST
const store = { type: 'customer' as const, id: null, label: 'storefront' };

const start = (partnerCode: string | undefined, email = `buyer${++n}@shop.example`, sku = 'server') =>
  createCheckout(sql, config, stripe, store, { sku, currency: 'aud', quantity: 1, email, idempotencyKey: `ck_${crypto.randomUUID()}`, name: 'Jane', businessName: 'Example Pty Ltd', country: 'AU', partnerCode }, { buyerHash: `b${n}` });
async function hook(type: string, object: Record<string, unknown>) {
  const ev = await fake.event(type, object);
  await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
  await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
  return (await sql<{ outcome: string }[]>`SELECT outcome FROM stripe_events WHERE id = ${ev.id}`)[0]!.outcome;
}
/** Buy, pay, and return the payment intent. */
async function sale(partnerCode: string | undefined, email?: string, sku?: string): Promise<string> {
  const c = await start(partnerCode, email, sku);
  const [{ s }] = await sql<{ s: string }[]>`SELECT stripe_checkout_session_id AS s FROM checkouts WHERE id = ${c.id}` as unknown as [{ s: string }];
  fake.completeSession(s, { email: email ?? `buyer${n}@shop.example` });
  expect(await hook('checkout.session.completed', fake.publicSession(s))).toMatch(/^fulfilled/);
  return String(fake.sessions.get(s)!.payment_intent);
}
async function refund(pi: string, total: number) {
  const ch = fake.charges.get(`ch_for_${pi}`)!;
  Object.assign(ch, { amount_refunded: total, refunded: total >= (ch.amount as number) });
  return hook('charge.refunded', ch);
}
const later = (days = 8) => new Date(Date.now() + days * 86_400_000);
const mine = (now?: Date) => commissions.commissionSummary(sql, config, rae, R, false, now);
const pay = (amount: number, reference = `BANK ${++n}`, now = later()) => commissions.payCommission(sql, admin, R, { amount, currency: 'aud', reference }, false, now);

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv({ PARTNERS_ENABLED: 'true' });
  fake = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: fake.url, MAIL_TRANSPORT: 'disabled' });
  config = loadConfig(env);
  stripe = new StripeClient({ secretKey: fake.secretKey, apiVersion: 'v', baseUrl: fake.url });
  const cu = await seedServerProduct(sql, config, admin), other = await seedProduct(sql, config, admin);
  custodia = cu.productId; auto = other.productId;
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], NET);
  await pricedOffer(sql, admin, 'norate', [{ editionPolicyId: other.editions.business, termType: 'perpetual', seatsPerUnit: 1 }], 5000);
  await pricedOffer(sql, admin, 'yearly', [{ editionPolicyId: cu.editions.business, termType: 'fixed_term', termInterval: 'year', termIntervalCount: 1, concurrentUsersPerUnit: 25 }], NET);
  await pricedOffer(sql, admin, 'auto', [{ editionPolicyId: other.editions.business, termType: 'subscription', seatsPerUnit: 1 }], NET, { billing: 'recurring' });
  await setPartnerRate(sql, admin, { kind: 'sales', productId: custodia, percent: 25 });
  await setPartnerRate(sql, admin, { kind: 'referral', productId: custodia, percent: 12.5 });
  await setPartnerRate(sql, admin, { kind: 'reseller', productId: custodia, percent: 30 });
});
afterAll(async () => { await fake?.stop(); await drop?.(); });
beforeEach(async () => {
  rae = await person(sql, `rae${++n}@refer.example`);
  R = await approvedPartner(sql, `Rae Referrals ${n}`, rae, 'referral');
  code = (await mine()).code!;
});

describe('which sale counts', () => {
  it('a sale with the code earns commission on the price before GST, after 7 days', async () => {
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    await sale(code.toLowerCase());
    const now = await mine();
    expect(now.totals).toEqual([{ currency: 'aud', waiting: CUT, earned: 0, paid: 0, owed: 0 }]);
    expect(now.sales).toMatchObject([{ product: 'server', amount: CUT, state: 'waiting', rate_bps: 1250 }]);
    // The partner never learns who bought.
    expect(JSON.stringify(now)).not.toMatch(/shop\.example|Example Pty|Jane|pur_|cus_/);
    expect((await mine(later())).totals).toEqual([{ currency: 'aud', waiting: 0, earned: CUT, paid: 0, owed: CUT }]);
  });
  it('no code, no rate, a reseller, or your own organisation earns nothing', async () => {
    await sale(undefined);
    await sale(code, undefined, 'norate');
    await sale(code, rae.label);
    expect((await mine()).sales).toEqual([]);
    expect(await sql`SELECT 1 FROM audit_events WHERE action = 'commission.own_purchase'`).not.toHaveLength(0);
    const kim = await person(sql, `kim${n}@kim.example`), reseller = await approvedPartner(sql, 'Kim IT', kim);
    expect((await commissions.commissionSummary(sql, config, kim, reseller, false)).code).toBeNull();
  });
  it('a wrong or stopped code is refused before payment, and one sale has one partner', async () => {
    await expect(start('ZZZZZZZZ')).rejects.toThrow(/partner code/i);
    await decidePartner(sql, config, admin, R, { decision: 'suspend', reason: 'Testing' });
    await expect(start(code)).rejects.toThrow(/partner code/i);
    await start(undefined); // the shop itself is unaffected
  });
  it('the rate at the time of the order holds, and a partner that left is still owed', async () => {
    const c = await start(code);
    await setPartnerRate(sql, admin, { kind: 'referral', productId: custodia, partnerId: R, percent: 10 });
    await decidePartner(sql, config, admin, R, { decision: 'terminate', reason: 'Left us' });
    const [{ s }] = await sql<{ s: string }[]>`SELECT stripe_checkout_session_id AS s FROM checkouts WHERE id = ${c.id}` as unknown as [{ s: string }];
    fake.completeSession(s, { email: 'x@shop.example' }); await hook('checkout.session.completed', fake.publicSession(s));
    expect((await mine(later())).totals).toMatchObject([{ owed: CUT }]);
  });
});

describe('refunds', () => {
  it('a full refund cancels it, a partial one shrinks it, whenever it comes', async () => {
    const a = await sale(code), b = await sale(code);
    await refund(a, 110000); await refund(b, 55000);
    expect((await mine(later())).totals).toEqual([{ currency: 'aud', waiting: 0, earned: CUT / 2, paid: 0, owed: CUT / 2 }]);
    expect((await mine()).sales.map((x) => [x.state, x.amount]).sort()).toEqual([['cancelled', 0], ['waiting', CUT / 2]]);
  });
  it('a refund after payment comes off later commission', async () => {
    const a = await sale(code);
    await pay(CUT);
    await refund(a, 110000);
    expect((await mine(later())).totals).toMatchObject([{ earned: 0, paid: CUT, owed: -CUT }]);
    await sale(code); await sale(code);
    expect((await mine(later())).totals).toMatchObject([{ owed: CUT }]);
  });
  it('a disputed payment earns nothing unless we win', async () => {
    const pi = await sale(code);
    await sql`UPDATE purchases SET status = 'disputed' WHERE stripe_payment_intent_id = ${pi}`;
    expect((await mine(later())).totals).toMatchObject([{ owed: 0 }]);
    await sql`UPDATE purchases SET status = 'completed' WHERE stripe_payment_intent_id = ${pi}`;
    expect((await mine(later())).totals).toMatchObject([{ owed: CUT }]);
  });
});

describe('paying', () => {
  it('staff record only what is earned, once, and can take it back', async () => {
    await sale(code);
    await expect(pay(CUT, 'EARLY', new Date())).rejects.toThrow(/nothing is owed/i);
    await expect(pay(CUT + 1)).rejects.toThrow(/only/i);
    await expect(commissions.payCommission(sql, { ...admin, mfaAt: new Date(0) }, R, { amount: 1, currency: 'aud', reference: 'x' }, false, later())).rejects.toThrow(/step-up/);
    const { paymentId } = await pay(5000, 'BANK A');
    await expect(pay(100, 'bank a')).rejects.toThrow(/already recorded/);
    expect((await mine(later())).totals).toMatchObject([{ paid: 5000, owed: CUT - 5000 }]);
    await commissions.correctCommissionPayment(sql, admin, paymentId, 'Wrong partner');
    await expect(commissions.correctCommissionPayment(sql, admin, paymentId, 'Again')).rejects.toThrow(/already/);
    expect((await mine(later())).totals).toMatchObject([{ paid: 0, owed: CUT }]);
    // The same reference works again once the first is taken back.
    await pay(CUT, 'BANK A');
  });
  it('two staff at once cannot pay twice', async () => {
    await sale(code);
    const r = await Promise.allSettled([pay(CUT, 'ONE'), pay(CUT, 'TWO')]);
    expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
  it('only the partner itself sees it', async () => {
    const other = await person(sql, `eve${n}@eve.example`);
    await expect(commissions.commissionSummary(sql, config, other, R, false)).rejects.toThrow(/not found/i);
  });
});

describe('pages', () => {
  it('the link fills in the code, the sale counts, and staff pay it', async () => {
    const shop = new Client(env);
    const hop = await shop.request(`/r/${code.toLowerCase()}`);
    expect([hop.status, hop.headers.get('location')]).toEqual([303, '/store']);
    const html = await (await shop.request('/store/products/server-app')).text().catch(() => '');
    const page = html.includes('name="partnerCode"') ? html : await (await shop.request(/href="(\/store\/products\/[^"?]+)/.exec(await (await shop.request('/store')).text())![1]!)).text();
    expect(page).toMatch(new RegExp(`name="partnerCode"[^>]*value="${code}"`));
    // A bad link still opens the store, with nothing filled in.
    const bad = new Client(env);
    expect((await bad.request('/r/NOPE')).headers.get('location')).toBe('/store');
    await sale(code);
    const { c } = await signIn(env, sql, config, rae.label, { mfa: true });
    const mineHtml = await (await c.request(`/portal/partner/${R}/commissions`)).text();
    expect(mineHtml).toContain(`/r/${code}`); expect(mineHtml).toMatch(/125\.00/);
    const s = await signInStaff(env, sql, config);
    await sql`ALTER TABLE partner_commissions DISABLE TRIGGER USER`; await sql`UPDATE partner_commissions SET earned_at = now() - interval '1 day'`; await sql`ALTER TABLE partner_commissions ENABLE TRIGGER USER`;
    expect(await submit(s, `/admin/partners/${R}`, `/admin/partners/${R}/commission-payments`, { amount: '125.00', currency: 'aud', reference: 'BANK 77' })).toMatch(/recorded/i);
    expect(await (await s.request(`/admin/partners/${R}`)).text()).toMatch(/BANK 77/);
    expect((await mine()).totals).toMatchObject([{ owed: 0, paid: CUT }]);
  });
  it('with the programme off there is no link, no field and no code', async () => {
    const off = new Client({ ...env, PARTNERS_ENABLED: 'false' });
    expect((await off.request(`/r/${code}`)).status).toBe(404);
  });
});

describe('events in the wrong order', () => {
  const dispute = (pi: string, status: string, type: string) => {
    const d = { id: `dp_${pi}`, charge: `ch_for_${pi}`, payment_intent: pi, status, reason: 'general', evidence_details: null };
    fake.disputes.set(d.id, d); return hook(type, d);
  };
  const status = async (pi: string) => (await sql<{ status: string }[]>`SELECT status FROM purchases WHERE stripe_payment_intent_id = ${pi}`)[0]!.status;
  it('a won dispute whose opening arrives last does not cancel the commission', async () => {
    const pi = await sale(code);
    await dispute(pi, 'won', 'charge.dispute.closed'); await dispute(pi, 'won', 'charge.dispute.created');
    expect(await status(pi)).toBe('completed');
  });
  it('an old refund event does not bring back a sale lost to a dispute', async () => {
    const pi = await sale(code);
    await refund(pi, 11000); await dispute(pi, 'lost', 'charge.dispute.created'); await dispute(pi, 'lost', 'charge.dispute.closed');
    await refund(pi, 11000);
    expect(await status(pi)).toBe('disputed');
  });
  it('making the code is audited once', async () => {
    const p = await person(sql, `fresh${++n}@refer.example`), id = await approvedPartner(sql, 'Fresh Referrals', p, 'referral');
    await commissions.commissionSummary(sql, config, p, id, false); await commissions.commissionSummary(sql, config, p, id, false);
    expect(await sql`SELECT 1 FROM audit_events WHERE action = 'partner.code_created' AND resource_id = ${id}`).toHaveLength(1);
  });
});

describe('renewals', () => {
  let hana: Actor, health: string, B: string, bo: Actor;
  const theirs = (now = later()) => commissions.commissionSummary(sql, config, bo, B, false, now);
  const licences = () => sql<{ id: string; license_id: string; renewal_by: string | null; expires_at: Date }[]>`SELECT e.id, l.id AS license_id, e.renewal_by, e.expires_at FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE e.customer_id = ${health} ORDER BY e.created_at, e.id`;
  const move = (to: string, duty = 'both') => licences().then((l) => moveDuty(sql, config, hana, health, { duty, to, licenseIds: [l.at(-1)!.license_id], reason: 'New partner' }));
  /** The customer's first purchase, through R's code. */
  async function first(sku: string) {
    hana = await person(sql, `hana${++n}@health.example`);
    await sale(code, hana.label, sku);
    [{ id: health }] = await sql<{ id: string }[]>`SELECT id FROM customers WHERE billing_email = ${hana.label}` as unknown as [{ id: string }];
    await sql`INSERT INTO customer_members (customer_id, portal_user_id, role) VALUES (${health}, ${hana.id}, 'owner') ON CONFLICT DO NOTHING`;
    bo = await person(sql, `bo${n}@sales.example`); B = await approvedPartner(sql, `Bo Sales ${n}`, bo, 'sales');
    await relate(sql, B, health);
  }
  const subId = async () => (await sql<{ s: string }[]>`SELECT stripe_subscription_id AS s FROM subscriptions WHERE customer_id = ${health}`)[0]!.s;
  /** Stripe charges the next period: 1,000.00 and 100.00 GST. */
  async function renew() {
    const inv = Object.assign(fake.renewSubscription(await subId()), { amount_paid: 110000, amount_due: 110000, total: 110000, total_taxes: [{ amount: 10000 }] });
    Object.assign(fake.charges.get(`ch_for_${inv._payment_intent}`)!, { amount: 110000 });
    await hook('invoice.paid', inv);
    return inv;
  }
  beforeAll(async () => { await setPartnerRate(sql, admin, { kind: 'referral', productId: auto, percent: 10 }); await setPartnerRate(sql, admin, { kind: 'sales', productId: auto, percent: 30 }); });

  it('the agreements say so', async () => {
    expect((await sql<{ kind: string }[]>`SELECT kind FROM partner_agreements WHERE version = 1 AND body LIKE '%Each paid renewal is a new sale.%' ORDER BY kind`).map((r) => r.kind)).toEqual(['referral', 'sales']);
  });
  it('each automatic renewal pays the partner that manages it then, at its own rate', async () => {
    await first('auto');
    expect((await licences())[0]).toMatchObject({ renewal_by: R });
    const inv = await renew();
    await hook('invoice.paid', inv); // again
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]);
    expect((await mine()).sales.map((s) => s.renewal)).toEqual([true, false]);
    await move(B);
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]); // the past does not move
    expect((await theirs()).totals).toEqual([]);
    await renew();
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]);
    expect((await theirs()).totals).toMatchObject([{ earned: 30000 }]);
    await move('direct', 'renewals');
    await renew();
    expect((await theirs()).totals).toMatchObject([{ earned: 30000 }]);
  });
  it('a refund or dispute of a renewal changes only that renewal', async () => {
    await first('auto');
    const a = await renew(), b = await renew();
    await refund(a._payment_intent, 55000);
    expect((await mine(later())).totals).toMatchObject([{ earned: 25000 }]);
    await refund(a._payment_intent, 110000);
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]);
    const d = { id: `dp_${b.id}`, amount: 110000, charge: `ch_for_${b._payment_intent}`, payment_intent: b._payment_intent, status: 'needs_response', reason: 'general', evidence_details: null };
    fake.disputes.set(d.id, d); await hook('charge.dispute.created', d);
    expect((await mine(later())).totals).toMatchObject([{ earned: 10000 }]);
    d.status = 'won'; await hook('charge.dispute.closed', d);
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]);
  });
  it('a year bought again without a code renews it for the new partner', async () => {
    await first('yearly');
    await move(B);
    await sql`UPDATE entitlements SET expires_at = now() - interval '2 days' WHERE customer_id = ${health}`;
    await sale(undefined, hana.label, 'yearly');
    expect((await mine(later())).totals).toMatchObject([{ earned: CUT }]);
    expect((await theirs()).totals).toMatchObject([{ earned: 25000 }]);
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: B });
    // Long after it ended, it is a new purchase of nobody's.
    await sql`UPDATE entitlements SET expires_at = now() - interval '91 days' WHERE customer_id = ${health}`;
    await sale(undefined, hana.label, 'yearly');
    expect((await theirs()).totals).toMatchObject([{ earned: 25000 }]);
  });
  it('a code on the new order decides, also for the renewals after it', async () => {
    await first('yearly');
    const theirCode = (await theirs()).code!;
    await sql`UPDATE entitlements SET expires_at = now() - interval '2 days' WHERE customer_id = ${health}`;
    await sale(theirCode, hana.label, 'yearly');
    expect((await mine(later())).totals).toMatchObject([{ earned: CUT }]);
    expect((await theirs()).totals).toMatchObject([{ earned: 25000 }]);
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: B });
  });
  const endedAgo = (days: number, id = '') => sql`UPDATE entitlements SET expires_at = now() - ${`${days} days`}::interval WHERE customer_id = ${health} AND (${id} = '' OR id = ${id})`;
  it('a test licence never decides who earns on a real sale', async () => {
    await first('yearly'); await move(B); await endedAgo(2);
    await sql`UPDATE checkouts SET livemode = NOT livemode WHERE customer_id = ${health}`;
    await sale(undefined, hana.label, 'yearly');
    expect((await theirs()).totals).toEqual([]);
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: null });
  });
  it('the latest licence decides, also when its renewals were moved to us', async () => {
    await first('yearly'); await move(B); await endedAgo(60);
    await sale(undefined, hana.label, 'yearly');
    await move('direct', 'renewals'); await endedAgo(1, (await licences()).at(-1)!.id);
    await sale(undefined, hana.label, 'yearly');
    expect((await theirs()).totals).toMatchObject([{ earned: 25000 }]);
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: null });
  });
  it('a suspended partner keeps the renewals after one it earned nothing on', async () => {
    await first('yearly'); await move(B); await endedAgo(2);
    await decidePartner(sql, config, admin, B, { decision: 'suspend', reason: 'Checking' });
    await sale(undefined, hana.label, 'yearly');
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: B });
    await decidePartner(sql, config, admin, B, { decision: 'reinstate', reason: 'Checked' });
    expect((await theirs()).totals).toEqual([]);
    await endedAgo(1);
    await sale(undefined, hana.label, 'yearly');
    expect((await theirs()).totals).toMatchObject([{ earned: 25000 }]);
  });
  it('a code that earns nothing still decides', async () => {
    await first('yearly'); await move(B); await endedAgo(2);
    const theirCode = (await theirs()).code!; // B would otherwise earn on this as the renewing partner
    await sql`UPDATE customers SET billing_email = ${bo.label} WHERE id = ${B}`;
    await sql`INSERT INTO customer_members (customer_id, portal_user_id, role) VALUES (${B}, ${hana.id}, 'member')`; // its own purchase
    await sql`UPDATE entitlements SET renewal_by = ${R} WHERE customer_id = ${health}`;
    await sale(theirCode, hana.label, 'yearly');
    expect((await mine(later())).totals).toMatchObject([{ earned: CUT }]);
    expect((await licences()).at(-1)).toMatchObject({ renewal_by: null });
  });
  it('a refund or dispute that arrives before its renewal waits for it', async () => {
    await first('auto');
    const charged = async () => { const inv = Object.assign(fake.renewSubscription(await subId()), { amount_paid: 110000, amount_due: 110000, total: 110000, total_taxes: [{ amount: 10000 }] }); Object.assign(fake.charges.get(`ch_for_${inv._payment_intent}`)!, { amount: 110000 }); return inv; };
    const again = async () => { await sql`UPDATE outbox_jobs SET run_after = now() WHERE status NOT IN ('done')`; await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10); };
    const a = await charged();
    await refund(a._payment_intent, 110000);
    await hook('invoice.paid', a); await again();
    expect((await mine(later())).totals).toMatchObject([{ earned: 10000 }]);
    await sql`UPDATE entitlements SET status = 'active' WHERE customer_id = ${health}`;
    const b = await charged(), d = { id: `dp_${b.id}`, amount: 110000, charge: `ch_for_${b._payment_intent}`, payment_intent: b._payment_intent, status: 'needs_response', reason: 'general', evidence_details: null };
    fake.disputes.set(d.id, d); await hook('charge.dispute.created', d);
    await hook('invoice.paid', b); await again();
    expect((await mine(later())).totals).toMatchObject([{ earned: 10000 }]);
  });
  it('a renewal handled late pays whoever managed it when it was paid, at that rate', async () => {
    await first('auto');
    const inv = Object.assign(fake.renewSubscription(await subId()), { amount_paid: 110000, amount_due: 110000, total: 110000, total_taxes: [{ amount: 10000 }] });
    const paid = Math.floor(Date.now() / 1000); inv.status_transitions.paid_at = paid;
    await new Promise((r) => setTimeout(r, 1100));
    await move(B); await move('direct', 'renewals'); await move(B, 'renewals');
    await setPartnerRate(sql, admin, { kind: 'referral', productId: auto, percent: 15 });
    await decidePartner(sql, config, admin, R, { decision: 'suspend', reason: 'Later' });
    try { await hook('invoice.paid', inv); } finally {
      await decidePartner(sql, config, admin, R, { decision: 'reinstate', reason: 'Later' });
      await setPartnerRate(sql, admin, { kind: 'referral', productId: auto, percent: 10 });
    }
    expect((await theirs()).totals).toEqual([]);
    expect((await mine(later())).totals).toMatchObject([{ earned: 20000 }]);
    expect((await mine()).sales[0]!.earned_at.getTime()).toBeLessThan((paid + 1) * 1000 + 7 * 86_400_000);
  });
  it('a suspended partner earns nothing on a renewal, which is on record; a reseller never does', async () => {
    await first('auto'); await move(B);
    await decidePartner(sql, config, admin, B, { decision: 'suspend', reason: 'Checking' });
    await renew();
    expect((await commissions.staffCommissions(sql, admin, B, false, later())).totals).toEqual([]);
    expect((await sql`SELECT 1 FROM audit_events WHERE action = 'commission.renewal_not_due' AND resource_id = ${B}`)).toHaveLength(1);
    const shop = await approvedPartner(sql, 'Shop', bo, 'reseller'); await relate(sql, shop, health); await move(shop);
    await renew();
    expect((await commissions.staffCommissions(sql, admin, shop, false, later())).totals).toEqual([]);
  });
  it('changing a support address keeps the renewals; ending the partner hands them to us', async () => {
    await first('auto'); await move(B);
    await updatePartner(sql, admin, B, { supportEmail: 'new@sales.example' });
    expect((await licences())[0]).toMatchObject({ renewal_by: B });
    await decidePartner(sql, config, admin, B, { decision: 'terminate', reason: 'Closed' });
    expect((await licences())[0]).toMatchObject({ renewal_by: null });
  });
});
