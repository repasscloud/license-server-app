// Money safety: test and live kept apart, nobody pays twice, trials happen once, every paid order
// is delivered or raised with an operator, and refunds are recorded and explained.
// Real PostgreSQL; Stripe is a test double.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import { appDataAad, openCompact } from '../../src/crypto/aead.ts';
import { toBytes, type Sql } from '../../src/db/client.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { drainJobs, frequentTick } from '../../src/jobs/runner.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { decodeUtf8 } from '../../src/lib/encoding.ts';
import { checkDelivery, listAlerts, resolveAlert } from '../../src/services/alerts.ts';
import { backfillEvents, reconcileCheckouts, receiveStripeWebhook, replayStripeEvent } from '../../src/services/billing.ts';
import { getOrder, listOrders, listUndeliveredOrders } from '../../src/services/orders.ts';
import { licenseFileForDownload } from '../../src/services/licensing.ts';
import { previewImport } from '../../src/services/catalogue-import.ts';
import * as catalogue from '../../src/services/catalogue.ts';
import { createCheckout, getCheckoutStatus } from '../../src/services/checkout.ts';
import { getInvoice, listInvoices, renderInvoicePdf } from '../../src/services/invoices.ts';
import { ensureStripeProduct, ensureStripeTaxRate } from '../../src/services/stripe-sync.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { makeOffer, seedProduct, seedServerProduct, superActor, testEnv } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, fake: FakeStripe, fakeLive: FakeStripe, stripe: StripeClient, live: StripeClient;
const actor = superActor();
const store = { type: 'customer' as const, id: null, label: 'storefront' };
const offers: Record<string, string> = {};

const client = (f: FakeStripe) => new StripeClient({ secretKey: f.secretKey, apiVersion: 'v', baseUrl: f.url });
const open = (sku: string, email: string, s = stripe, key = `ck_${crypto.randomUUID()}`, buyerHash = 'browser-1') =>
  createCheckout(sql, config, s, store, { sku, currency: 'aud', quantity: 1, email, idempotencyKey: key, name: 'Jane Citizen', businessName: 'Example Pty Ltd', country: 'AU' }, { buyerHash });
const sessionOf = async (id: string) => (await sql<{ s: string }[]>`SELECT stripe_checkout_session_id AS s FROM checkouts WHERE id = ${id}`)[0]!.s;
const row = async (id: string) => (await sql<{ status: string; failure_reason: string | null; livemode: boolean }[]>`SELECT status, failure_reason, livemode FROM checkouts WHERE id = ${id}`)[0]!;
const licences = (email: string) => sql<{ id: string; status: string }[]>`SELECT l.id, e.status FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id JOIN customers c ON c.id = e.customer_id WHERE c.billing_email = ${email}`;
async function hook(type: string, object: Record<string, unknown>) {
  const ev = await fake.event(type, object);
  await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
  await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
  return (await sql<{ status: string; outcome: string }[]>`SELECT status, outcome FROM stripe_events WHERE id = ${ev.id}`)[0]!;
}
async function pay(id: string, email: string) {
  const s = await sessionOf(id);
  fake.completeSession(s, { email });
  return { session: fake.sessions.get(s)!, ...(await hook('checkout.session.completed', fake.publicSession(s))) };
}
async function refund(pi: string, total: number) {
  const ch = fake.charges.get(`ch_for_${pi}`)!;
  Object.assign(ch, { amount_refunded: total, refunded: total >= ch.amount });
  return hook('charge.refunded', ch);
}
/** Queued emails for one template, decrypted. */
async function mails(template: string) {
  const rows = await sql<{ id: string; payload_ciphertext: Uint8Array; payload_key_version: number }[]>`SELECT id, payload_ciphertext, payload_key_version FROM email_outbox WHERE template_key = ${template} ORDER BY created_at, id`;
  return Promise.all(rows.map(async (r) => JSON.parse(decodeUtf8(await openCompact(config.appDataKeys, toBytes(r.payload_ciphertext), r.payload_key_version, appDataAad('email-outbox', r.id)))) as { to: string; vars: Record<string, string>; invoiceId: string | null }));
}

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv();
  fake = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: fake.url, OPERATOR_ALERT_EMAIL: 'ops@example.test' });
  config = loadConfig(env);
  fakeLive = await new FakeStripe('unused').start();
  fakeLive.secretKey = 'sk_live_fake';
  stripe = client(fake);
  live = client(fakeLive);
  const cu = await seedServerProduct(sql, config, actor);
  const cd = await seedProduct(sql, config, actor);
  const add = async (sku: string, component: Record<string, unknown>, amount: number, extra: Record<string, unknown> = {}) => {
    const o = (await makeOffer(sql, actor, sku, [component], extra)) as unknown as { id: string };
    await catalogue.createPriceSet(sql, actor, o.id, { recurringInterval: extra.billing === 'recurring' ? 'year' : null,
      prices: catalogue.STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: amount, ...(currency === 'aud' && amount ? { taxRatePercent: 10, taxLabel: 'GST' } : {}) })) });
    await catalogue.setOfferStatus(sql, actor, o.id, 'active', false);
    offers[sku] = o.id;
  };
  await add('business', { editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }, 249900);
  await add('trial', { editionPolicyId: cu.editions.trial, termType: 'fixed_term', termInterval: 'day', termIntervalCount: 14, concurrentUsersPerUnit: 5 }, 0, { billing: 'free' });
  await add('annual', { editionPolicyId: cd.editions.business, termType: 'subscription', seatsPerUnit: 3, trialDays: 30 }, 10000, { billing: 'recurring' });
});
afterAll(async () => { await fake?.stop(); await fakeLive?.stop(); await drop?.(); });
beforeEach(async () => { await sql`UPDATE operator_alerts SET resolved_at = now() WHERE resolved_at IS NULL`; });

describe('test and live', () => {
  it('the stated mode must match the key; anything else switches Stripe off', () => {
    const prod = { ENVIRONMENT: 'production', PUBLIC_BASE_URL: 'https://x.example', STRIPE_API_BASE: undefined };
    const cfg = (o: Partial<Env>) => loadConfig(testEnv({ ...prod, ...o }));
    for (const [mode, key, problem] of [
      ['live', 'sk_live_a', null], ['live', 'rk_live_a', null], ['test', 'rk_test_a', null],
      ['live', 'sk_test_a', /not a live-mode key/], ['test', 'sk_live_a', /not a test-mode key/], [undefined, 'sk_live_a', /STRIPE_MODE/], ['yes', 'sk_live_a', /STRIPE_MODE/],
    ] as const) {
      const c = cfg({ STRIPE_MODE: mode, STRIPE_SECRET_KEY: key });
      if (problem === null) { expect(c.stripeProblem).toBeNull(); expect(c.has('STRIPE_SECRET_KEY')).toBe(true); continue; }
      expect(c.stripeProblem).toMatch(problem);
      expect(c.has('STRIPE_SECRET_KEY')).toBe(false);
      expect(() => c.secret('STRIPE_SECRET_KEY')).toThrow();
      expect(c.missingSecrets().join()).toMatch(problem);
      expect(c.missingSecrets().join()).not.toContain(key);
    }
    expect(loadConfig(testEnv({ ENVIRONMENT: 'staging', PUBLIC_BASE_URL: 'https://x.example', STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_a' })).stripeProblem).toMatch(/not allowed in staging/);
    const link = (m: string, l: string) => cfg({ STRIPE_MODE: m, STRIPE_SECRET_KEY: `sk_${m}_a`, STRIPE_CUSTOMER_PORTAL_LOGIN_URL: `https://billing.stripe.com/p/login/${l}` }).stripePortalLoginUrl;
    expect([link('live', 'test_abc'), link('test', 'abc')]).toEqual([null, null]);
    expect([link('live', 'abc'), link('test', 'test_abc')].every(Boolean)).toBe(true);
  });

  it('a production still in test mode gives nobody a licence for a test card, except listed testers', async () => {
    const c = loadConfig(testEnv({ ENVIRONMENT: 'production', PUBLIC_BASE_URL: 'https://x.example', STRIPE_MODE: 'test', TEST_PURCHASE_EMAILS: 'Owner@example.test, b@example.test' }));
    expect(['owner@example.test', 'b@example.test', 'anyone@example.test'].map(c.purchasesOpenTo)).toEqual([true, true, false]);
    const before = fake.sessions.size;
    await expect(createCheckout(sql, c, stripe, store, { sku: 'business', currency: 'aud', quantity: 1, email: 'anyone@example.test', idempotencyKey: 'ck_closed_store_00001', businessName: 'X', country: 'AU' })).rejects.toThrow(/not open for purchases/);
    expect(fake.sessions.size).toBe(before);
    expect(loadConfig(testEnv({ ENVIRONMENT: 'production', PUBLIC_BASE_URL: 'https://x.example', STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_a' })).purchasesOpenTo('anyone@example.test')).toBe(true);
  });

  it('keeps separate Stripe customers, products and tax rates, and a rehearsal never blocks a real purchase', async () => {
    const email = 'both@modes.example';
    expect((await pay((await open('business', email)).id, email)).outcome).toMatch(/^fulfilled/);
    await expect(open('business', email)).rejects.toThrow(/already licensed/);
    const real = await open('business', email, live);
    const s = fakeLive.sessions.get(await sessionOf(real.id))!;
    expect((await row(real.id)).livemode).toBe(true);
    expect([...fakeLive.customers.keys()]).toEqual([s.customer]);
    expect((await sql`SELECT livemode FROM stripe_customers s JOIN customers c ON c.id = s.customer_id WHERE c.billing_email = ${email} ORDER BY 1`).map((r) => r.livemode)).toEqual([false, true]);
    expect((await sql`SELECT livemode FROM stripe_tax_rates WHERE display_name = 'GST' ORDER BY 1`).map((r) => r.livemode)).toEqual([false, true]);
    expect((await sql`SELECT livemode FROM stripe_product_mappings WHERE offer_id = ${offers.business!} ORDER BY 1`).map((r) => r.livemode)).toEqual([false, true]);
    expect(await ensureStripeTaxRate(sql, stripe, 'GST', 1000)).not.toBe(await ensureStripeTaxRate(sql, live, 'GST', 1000));
    expect(await ensureStripeProduct(sql, stripe, offers.business!)).toBeTruthy();
    // Importing the live product for an offer that was rehearsed in test mode is not a conflict.
    const csv = (id: string) => `product_id,name,_meta:sku,_ls:import,_ls:product,_ls:major,_ls:edition,_ls:billing,_ls:price:aud\n${id},business,business,yes,custodia,1,business,one_time,249900\n`;
    const errors = async (s: StripeClient, id: string) => (await previewImport(sql, s, actor, { csv: csv(id), fileName: 'x.csv' })).plan.rows[0]!.errors.join('; ');
    const product = async (livemode: boolean) => (await sql<{ p: string }[]>`SELECT stripe_product_id AS p FROM stripe_product_mappings WHERE offer_id = ${offers.business!} AND livemode = ${livemode}`)[0]!.p;
    expect(await errors(live, await product(true))).not.toMatch(/is linked to Stripe product/);
    expect(await errors(stripe, await product(false))).not.toMatch(/is linked to Stripe product/);
    expect(await errors(live, fakeLive.createProductDirect('Other'))).toMatch(/is linked to Stripe product/);
    // Work left over from the other mode is not looked up with this mode's key.
    await sql`UPDATE checkouts SET created_at = now() - interval '1 hour' WHERE id = ${real.id}`;
    const seen = fake.requests.length;
    expect((await reconcileCheckouts(sql, config, stripe, 50)).join()).not.toContain(real.id);
    expect(fake.requests.slice(seen).some((r) => r.path.includes(s.id))).toBe(false);
  });
});

describe('paying once', () => {
  it('opening a second checkout closes the first; one already paid blocks it', async () => {
    const email = 'tabs@buyer.example';
    const a = await open('business', email);
    const b = await open('business', email);
    expect([(await row(a.id)).status, (await row(b.id)).status]).toEqual(['expired', 'open']);
    expect(fake.sessions.get(await sessionOf(a.id))!.status).toBe('expired');
    fake.completeSession(await sessionOf(b.id), { email }); // paid, webhook not here yet
    await expect(open('business', email)).rejects.toThrow(/already being processed.*do not pay again/);
    // A different edition is a different purchase.
    expect((await open('trial', email)).status).toBe('open');
  });

  it("a stranger who knows the email address cannot close someone's checkout", async () => {
    const email = 'victim@buyer.example';
    const a = await open('business', email);
    const b = await open('business', email, stripe, undefined, 'browser-2');
    expect([(await row(a.id)).status, (await row(b.id)).status]).toEqual(['open', 'open']);
    expect(fake.sessions.get(await sessionOf(a.id))!.status).toBe('open');
    fake.completeSession(await sessionOf(a.id), { email });
    await expect(open('business', email, stripe, undefined, 'browser-2')).rejects.toThrow(/already being processed/);
    // Over HTTP the browser is recognised by its own cookie.
    const buy = async (c: Client) => (await c.request('/checkout', { method: 'POST', form: { sku: 'business', currency: 'aud', quantity: '1', email: 'http@buyer.example', idempotencyKey: `ck_${crypto.randomUUID()}`, name: 'Jane', businessName: 'Example', country: 'AU' } })).headers.get('location')!.split('/').pop()!;
    const [first, other] = [new Client(env), new Client(env)];
    const s1 = await buy(first), s2 = await buy(other);
    expect(fake.sessions.get(s1)!.status).toBe('open');
    await buy(first);
    expect([fake.sessions.get(s1)!.status, fake.sessions.get(s2)!.status]).toEqual(['expired', 'open']);
  });

  it('two payments at the same moment: one licence, one alert, a truthful page, and the refund closes it', async () => {
    const email = 'twice@buyer.example';
    const a = await open('business', email);
    const b = await open('business', email);
    const sa = await sessionOf(a.id);
    await sql`UPDATE checkouts SET status = 'open' WHERE id = ${a.id}`;
    fake.sessions.get(sa)!.status = 'open';
    const events = [];
    for (const id of [a.id, b.id]) { const s = await sessionOf(id); fake.completeSession(s, { email }); events.push(await fake.event('checkout.session.completed', fake.publicSession(s))); }
    for (const ev of events) await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
    const deps = { sql, config, stripe, mail: new DisabledTransport(), log: () => {} };
    await Promise.all([drainJobs(deps, 1), drainJobs(deps, 1)]);
    expect(await licences(email)).toHaveLength(1);
    const held = [a.id, b.id].map(async (id) => ({ id, ...(await row(id)) }));
    const [dup, ...none] = (await Promise.all(held)).filter((r) => r.status === 'needs_review');
    expect(none).toEqual([]);
    const [alert, ...others] = await listAlerts(sql);
    expect(others).toEqual([]);
    const pi = fake.sessions.get(await sessionOf(dup!.id))!.payment_intent as string;
    expect(alert).toMatchObject({ kind: 'duplicate_payment', subject_id: dup!.id, livemode: false });
    expect(alert!.action).toContain(pi);
    expect((await mails('order_under_review')).at(-1)!.to).toBe(email);
    expect((await mails('operator_alert')).at(-1)).toMatchObject({ to: 'ops@example.test', vars: { summary: expect.stringMatching(/^\[test mode\] .*paid for twice/) } });
    expect(JSON.stringify((await mails('operator_alert')).at(-1)!.vars)).not.toContain(email);
    const page = await (await new Client(env).request(`/checkout/${dup!.id}/return`)).text();
    expect(page).toMatch(/received your payment.*do not pay again/s);
    expect(page).not.toMatch(/not been charged/);
    // A partial refund does not settle it; a full one does, and nothing is ever delivered for it.
    await refund(pi, 100);
    expect(await listAlerts(sql)).toHaveLength(1);
    await refund(pi, fake.charges.get(`ch_for_${pi}`)!.amount);
    expect(await listAlerts(sql)).toHaveLength(0);
    await sql`UPDATE entitlements SET status = 'revoked' WHERE id IN (SELECT entitlement_id FROM licenses WHERE id = ${(await licences(email))[0]!.id})`;
    expect((await hook('checkout.session.completed', fake.publicSession(await sessionOf(dup!.id)))).outcome).toMatch(/refunded/);
    expect(await licences(email)).toHaveLength(1);
  });

  it('retrying a request whose payment went wrong never reopens the old session', async () => {
    const email = 'debit@buyer.example';
    const key = 'ck_async_failure_000001';
    const a = await open('business', email, stripe, key);
    const s = await sessionOf(a.id);
    fake.completeSession(s, { email, paymentStatus: 'unpaid' });
    await hook('checkout.session.completed', fake.publicSession(s));
    await expect(open('business', email)).rejects.toThrow(/already being processed/);
    await hook('checkout.session.async_payment_failed', fake.publicSession(s));
    expect(await open('business', email, stripe, key)).toMatchObject({ id: a.id, status: 'failed', url: null });
    expect((await open('business', email)).status).toBe('open');
  });
});

describe('trials', () => {
  it('a free trial is given once per email address, even after it ends', async () => {
    const email = 'trial@buyer.example';
    expect((await pay((await open('trial', email)).id, email)).outcome).toMatch(/^fulfilled/);
    await sql`UPDATE entitlements SET expires_at = now() - interval '1 day' WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${(await licences(email))[0]!.id})`;
    await expect(open('trial', email)).rejects.toThrow(/trial has already been used/);
    expect((await open('business', email)).status).toBe('open');
  });

  it('two trials opened together give one licence and no alert, because nobody paid', async () => {
    const email = 'trial2@buyer.example';
    const a = await open('trial', email);
    const b = await open('trial', email);
    await sql`UPDATE checkouts SET status = 'open' WHERE id = ${a.id}`;
    fake.sessions.get(await sessionOf(a.id))!.status = 'open';
    await pay(a.id, email);
    expect((await pay(b.id, email)).outcome).toMatch(/^not delivered/);
    expect((await row(b.id)).status).toBe('failed');
    expect(await licences(email)).toHaveLength(1);
    expect(await listAlerts(sql)).toEqual([]);
  });

  it('subscription trial days are only for the first subscription', async () => {
    const email = 'sub@buyer.example';
    const days = async (id: string) => fake.sessions.get(await sessionOf(id))!._params.subscription_data.trial_period_days;
    const first = await open('annual', email);
    expect(await days(first.id)).toBe('30');
    await pay(first.id, email);
    await sql`UPDATE entitlements SET expires_at = now() - interval '1 day' WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${(await licences(email))[0]!.id})`;
    expect(await days((await open('annual', email)).id)).toBeUndefined();
  });
});

describe('paid but not delivered', () => {
  it('an order that does not match ours is held, explained and raised; replaying after a fix delivers it', async () => {
    const email = 'mismatch@buyer.example';
    const a = await open('business', email);
    const s = fake.sessions.get(await sessionOf(a.id))!;
    s._line_items[0].quantity = 2;
    expect((await pay(a.id, email)).outcome).toMatch(/^held: quarantined: quantity differs/);
    expect((await row(a.id)).status).toBe('needs_review');
    expect(await licences(email)).toEqual([]);
    expect((await listAlerts(sql)).map((x) => x.kind)).toEqual(['order_not_delivered']);
    // Support sees where it stopped; the buyer sees it in the portal until it is delivered.
    expect((await getOrder(sql, a.id)).steps.map((x) => `${x.label} ${x.state}`)).toEqual(['Payment done', 'Licence problem']);
    expect((await listUndeliveredOrders(sql, email, false)).map((x) => x.id)).toEqual([a.id]);
    expect(await listUndeliveredOrders(sql, 'someone@else.example', false)).toEqual([]);
    await expect(open('business', email)).rejects.toThrow(/do not pay again/);
    s._line_items[0].quantity = 1;
    const [ev] = await sql<{ id: string }[]>`SELECT id FROM stripe_events WHERE object_id = ${s.id}`;
    // Also after the stored payload has been purged.
    await sql`UPDATE stripe_events SET payload = '{"purged": true}' WHERE id = ${ev!.id}`;
    await replayStripeEvent(sql, actor, ev!.id);
    await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
    expect(await row(a.id)).toMatchObject({ status: 'completed', failure_reason: null });
    expect(await listUndeliveredOrders(sql, email, false)).toEqual([]);
    expect(await licences(email)).toHaveLength(1);
    expect(await listAlerts(sql)).toEqual([]);
  });

  it('an event that keeps failing is raised early and cleared when it succeeds', async () => {
    const email = 'stuck@buyer.example';
    const a = await open('business', email);
    const s = await sessionOf(a.id);
    fake.completeSession(s, { email });
    fake.failNext(/GET \/v1\/checkout\/sessions/, 500, 4);
    const ev = await fake.event('checkout.session.completed', fake.publicSession(s));
    await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
    const run = async () => {
      await sql`UPDATE outbox_jobs SET run_after = now() WHERE status = 'pending'`;
      await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
    };
    for (let i = 0; i < 3; i++) await run();
    expect(await listAlerts(sql)).toEqual([]);
    await run();
    expect((await listAlerts(sql)).map((x) => [x.kind, x.subject_id])).toEqual([['stripe_event_failed', ev.id]]);
    await run();
    expect(await licences(email)).toHaveLength(1);
    expect(await listAlerts(sql)).toEqual([]);
  });

  it('a backfill carries on where the last one stopped, so old events are reached', async () => {
    fake.events = Array.from({ length: 620 }, (_, i) => ({ id: `evt_old_${String(620 - i).padStart(4, '0')}`, type: 'charge.refunded', created: 1, livemode: false, api_version: null, data: { object: { id: 'ch_other_project' } } }));
    const first = await backfillEvents(sql, stripe, actor, 0);
    expect(first).toEqual({ fetched: 500, stored: 500, next: 'evt_old_0121' });
    expect(await backfillEvents(sql, stripe, actor, 0, first.next)).toEqual({ fetched: 120, stored: 120, next: null });
    await expect(backfillEvents(sql, stripe, actor, 0, 'x&limit=1')).rejects.toThrow(/event id/);
    fake.events = [];
    await sql`DELETE FROM outbox_jobs WHERE payload->>'eventId' LIKE 'evt_old_%'`;
  });

  it('notices that Stripe is not calling the webhook', async () => {
    const email = 'nohook@buyer.example';
    const a = await open('business', email);
    fake.completeSession(await sessionOf(a.id), { email });
    await sql`UPDATE checkouts SET created_at = now() - interval '1 hour' WHERE id = ${a.id}`;
    await reconcileCheckouts(sql, config, stripe, 50);
    expect(await licences(email)).toHaveLength(1);
    const [alert] = await listAlerts(sql);
    expect(alert!.kind).toBe('webhooks_not_arriving');
    await expect(resolveAlert(sql, actor, alert!.id, ' ')).rejects.toThrow(/what was done/);
    await expect(resolveAlert(sql, { ...actor, permissions: new Set(['webhooks:read']) }, alert!.id, 'fixed it')).rejects.toThrow();
    await resolveAlert(sql, actor, alert!.id, 'corrected the signing secret');
    expect(await listAlerts(sql)).toEqual([]);
    expect((await listAlerts(sql, { includeResolved: true })).find((x) => x.id === alert!.id)!.resolved_by).toBe('test-admin');
  });
});

describe('refunds and disputes', () => {
  it('records each refund once as a numbered adjustment note that adds up to the invoice, and emails it', async () => {
    const email = 'refund@buyer.example';
    const { session } = await pay((await open('business', email)).id, email);
    const [c] = await sql<{ id: string }[]>`SELECT id FROM customers WHERE billing_email = ${email}`;
    const before = (await mails('refund_confirmation')).length;
    await refund(session.payment_intent, 33333);
    await refund(session.payment_intent, 33333);
    expect((await licences(email))[0]!.status).toBe('active');
    await refund(session.payment_intent, 274890);
    const docs = (await listInvoices(sql, c!.id)).filter((i) => i.kind === 'refund').sort((a, b) => a.number - b.number);
    const full = await Promise.all(docs.map((d) => getInvoice(sql, d.id)));
    expect(full.map((d) => [d.snapshot.total, d.snapshot.tax, d.snapshot.subtotal])).toEqual([[33333, 3030, 30303], [241557, 21960, 219597]]);
    expect((await licences(email))[0]!.status).toBe('revoked');
    const sent = (await mails('refund_confirmation')).slice(before);
    expect(sent.map((m) => m.vars.licenceText)).toEqual([expect.stringMatching(/has not changed/), expect.stringMatching(/ends licence lic_.*remove it/)]);
    expect(sent.map((m) => m.invoiceId)).toEqual(docs.map((d) => d.id));
    expect(sent[0]!.vars).toMatchObject({ documentName: 'Adjustment Note', amount: expect.stringContaining('333.33') });
    expect(await sql`SELECT 1 FROM email_outbox WHERE template_key = 'entitlement_revoked' AND business_key LIKE ${`revoked:${(await licences(email))[0]!.id}:%`}`).toHaveLength(0); // one email, not two
    const pdf = Buffer.from(renderInvoicePdf(config, full[0]!)).toString('latin1');
    for (const text of ['Adjustment Note', 'REFUNDED', full[0]!.snapshot.adjusts!.number]) expect(pdf).toContain(text);
    for (const text of ['Paid in full', 'Balance due', 'Thank you']) expect(pdf).not.toContain(text);
  });

  it('refunding a subscription payment finds the purchase through its invoice', async () => {
    const email = 'subrefund@buyer.example';
    const { session } = await pay((await open('annual', email)).id, email);
    const inv = fake.invoices.get(session.invoice)!;
    await refund(inv._payment_intent, inv.amount_paid);
    expect((await sql<{ status: string }[]>`SELECT p.status FROM purchases p JOIN customers c ON c.id = p.customer_id WHERE c.billing_email = ${email}`)[0]!.status).toBe('refunded');
    expect((await licences(email))[0]!.status).toBe('revoked');
    const [order] = await listOrders(sql, { q: email });
    expect((await getOrder(sql, order!.id)).events.map((e) => e.type)).toContain('charge.refunded');
  });

  it("other projects' payments in the same Stripe account are ignored quietly", async () => {
    const ch = { id: 'ch_other', payment_intent: 'pi_other', amount: 500, amount_refunded: 500, refunded: true, metadata: {} };
    fake.charges.set(ch.id, ch);
    expect((await hook('charge.refunded', ch)).outcome).toMatch(/^ignored/);
    expect(await listAlerts(sql)).toEqual([]);
  });

  it('a payment refunded before we process it is never delivered', async () => {
    const email = 'early@buyer.example';
    const a = await open('business', email);
    const s = await sessionOf(a.id);
    fake.completeSession(s, { email });
    const pi = fake.sessions.get(s)!.payment_intent as string;
    await refund(pi, fake.charges.get(`ch_for_${pi}`)!.amount);
    expect((await hook('checkout.session.completed', fake.publicSession(s))).outcome).toMatch(/refunded/);
    expect(await licences(email)).toEqual([]);
  });

  it('many small refunds never add up to more tax than was charged', async () => {
    const email = 'cents@buyer.example';
    const { session } = await pay((await open('business', email)).id, email);
    // Eleven cents hold exactly one cent of tax, so six cents round up each time on their own.
    for (const total of [6, 12, 18, 24, 274889, 274890]) expect((await refund(session.payment_intent, total)).status).toBe('processed');
    const [sum] = await sql<{ total: number; tax: number }[]>`SELECT sum(i.total)::int AS total, sum(i.tax)::int AS tax FROM customer_invoices i JOIN customers c ON c.id = i.customer_id WHERE c.billing_email = ${email} AND i.kind = 'refund'`;
    expect(sum).toEqual({ total: 274890, tax: 24990 });
    expect((await licences(email))[0]!.status).toBe('revoked');
    const [paid] = await listOrders(sql, { q: email });
    expect(paid!.status).toBe('refunded');
    expect((await getOrder(sql, paid!.id)).steps.map((s) => s.detail).slice(0, 2)).toEqual(['Confirmed, then refunded in full.', 'Delivered, now revoked.']);
  });

  it('a failed refund or a dispute on an order that was never delivered is raised too', async () => {
    const email = 'heldrefund@buyer.example';
    const a = await open('business', email);
    fake.sessions.get(await sessionOf(a.id))!._line_items[0].quantity = 2;
    const { session } = await pay(a.id, email);
    const pi = session.payment_intent as string;
    fake.disputes.set('dp_2', { id: 'dp_2', charge: `ch_for_${pi}`, payment_intent: pi, status: 'needs_response', reason: 'general', evidence_details: null });
    expect((await hook('charge.dispute.created', { id: 'dp_2' })).outcome).toMatch(/undelivered order/);
    await refund(pi, fake.charges.get(`ch_for_${pi}`)!.amount);
    // Support and the buyer see a refund, not a failed payment.
    const [order] = await listOrders(sql, { q: a.id, status: 'refunded' });
    expect(order!.status).toBe('refunded');
    expect((await getOrder(sql, a.id)).steps).toEqual([{ label: 'Payment', state: 'stopped', detail: expect.stringMatching(/refunded in full\. No licence/) }]);
    expect((await getCheckoutStatus(sql, a.id)).status).toBe('refunded');
    expect(await listOrders(sql, { q: a.id, status: 'failed' })).toEqual([]);
    fake.refunds.set('re_2', { id: 're_2', status: 'failed', payment_intent: pi });
    await hook('refund.failed', { id: 're_2' });
    expect((await listAlerts(sql)).map((x) => x.kind).sort()).toEqual(['dispute_opened', 'refund_failed']);
    expect((await getOrder(sql, a.id)).alerts.map((x) => x.id)).toHaveLength(3); // held, disputed, refund returned
  });

  it('a dispute is raised with its deadline and closed with it; a failed refund is raised', async () => {
    const email = 'dispute@buyer.example';
    const { session } = await pay((await open('business', email)).id, email);
    const due = Math.floor(Date.now() / 1000) + 5 * 86400;
    const d = { id: 'dp_1', charge: `ch_for_${session.payment_intent}`, payment_intent: session.payment_intent, status: 'needs_response', reason: 'product_not_received', evidence_details: { due_by: due } };
    fake.disputes.set(d.id, d);
    await hook('charge.dispute.created', d);
    const [alert] = await listAlerts(sql);
    expect(alert).toMatchObject({ kind: 'dispute_opened', summary: expect.stringContaining('product not received') });
    expect(alert!.due_at!.getTime()).toBe(due * 1000);
    const [order] = await listOrders(sql, { q: email, status: 'disputed' });
    const seen = async () => { const o = await getOrder(sql, order!.id); return { payment: o.steps[0]!.state, alerts: o.alerts.map((x) => !!x.resolved_at), events: o.events.map((e) => e.type) }; };
    expect(await seen()).toEqual({ payment: 'problem', alerts: [false], events: ['checkout.session.completed', 'charge.dispute.created'] });
    d.status = 'won';
    await hook('charge.dispute.closed', d);
    expect(await listAlerts(sql)).toEqual([]);
    fake.refunds.set('re_1', { id: 're_1', status: 'failed', payment_intent: session.payment_intent });
    await hook('refund.failed', { id: 're_1' });
    expect((await listAlerts(sql)).map((x) => x.kind)).toEqual(['refund_failed']);
    expect(await seen()).toEqual({ payment: 'done', alerts: [false, true], events: ['checkout.session.completed', 'charge.dispute.created', 'charge.dispute.closed', 'refund.failed'] });
  });
});

describe('running the shop', () => {
  const tick = () => frequentTick({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} });

  it('taking an offer off sale stops new orders, but a buyer already paying is served and earlier licences stay', async () => {
    const early = 'earlier@pause.example', late = 'paying@pause.example';
    await pay((await open('business', early)).id, early);
    const started = await open('business', late);
    await catalogue.setOfferStatus(sql, actor, offers.business!, 'draft', false);
    try {
      await expect(open('business', 'new@pause.example')).rejects.toThrow();
      expect((await pay(started.id, late)).outcome).toMatch(/^fulfilled/);
      for (const email of [early, late]) {
        const [l] = await licences(email);
        expect(l!.status).toBe('active');
        expect((await licenseFileForDownload(sql, config, actor, l!.id)).envelope.payload).toEqual(expect.any(String));
      }
    } finally { await catalogue.setOfferStatus(sql, actor, offers.business!, 'active', false); }
  });

  it('an undelivered customer email, a stopped job and a stalled queue are raised once and close when they recover', async () => {
    const email = 'nomail@buyer.example';
    await pay((await open('business', email)).id, email);
    await sql`UPDATE email_outbox SET status = 'sent'`;
    const [mail] = await sql<{ id: string }[]>`UPDATE email_outbox SET status = 'dead' WHERE id = (SELECT id FROM email_outbox WHERE template_key = 'purchase_confirmation' ORDER BY created_at DESC LIMIT 1) RETURNING id`;
    const [job] = await sql<{ id: string }[]>`INSERT INTO outbox_jobs (kind, status, dedupe_key) VALUES ('stripe.sync_offer', 'dead', 'stopped-1') RETURNING id::text`;
    await sql`INSERT INTO email_outbox (id, business_key, template_key, category, recipient_hash, next_attempt_at) VALUES ('eml_late', 'late:1', 'portal_login', 'security', 'x', now() - interval '2 hours')`;
    for (let i = 0; i < 2; i++) await checkDelivery(sql, config, actor, false);
    const alerts = await listAlerts(sql);
    expect(alerts.map((a) => [a.kind, a.subject_id]).sort()).toEqual([['email_not_delivered', mail!.id], ['email_queue_stalled', 'email_queue'], ['job_stopped', job!.id]]);
    expect(JSON.stringify(alerts)).not.toContain(email);
    // Trying again and failing is not recovery: the alert stays open while nothing is delivered.
    await sql`UPDATE email_outbox SET status = 'failed', attempts = 4, created_at = now() - interval '2 hours', next_attempt_at = now() + interval '30 minutes' WHERE id = 'eml_late'`;
    await checkDelivery(sql, config, actor, false);
    expect((await listAlerts(sql)).map((a) => a.kind)).toContain('email_queue_stalled');
    await sql`UPDATE email_outbox SET status = 'sent'`;
    await sql`UPDATE outbox_jobs SET status = 'done' WHERE dedupe_key = 'stopped-1'`;
    await tick();
    expect((await listAlerts(sql)).map((a) => a.kind)).toEqual([]);
    // Closing one by hand is final: the same failure is not raised again.
    await sql`UPDATE email_outbox SET status = 'dead' WHERE id = ${mail!.id}`;
    await tick();
    expect(await listAlerts(sql)).toEqual([]);
  });
});
