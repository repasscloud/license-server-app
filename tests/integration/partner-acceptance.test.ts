// The whole programme as people use it (#113, #120): one Health organisation and one sign-in, a direct purchase, two resellers, a referral and a
// sales partner. The Worker connects with the least-privilege database role, as in production.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import { createSql, type Sql } from '../../src/db/client.ts';
import { DisabledTransport } from '../../src/integrations/mail.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { dailyTick, drainJobs } from '../../src/jobs/runner.ts';
import { receiveStripeWebhook } from '../../src/services/billing.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { seedServerProduct, superActor, testEnv } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import { lastEmail, person, pricedOffer, signIn, signInStaff, submit } from '../helpers/partners.ts';

let owner: Sql, sql: Sql, drop: () => Promise<void>, env: Env, config: Config, fake: FakeStripe, stripe: StripeClient, staff: Client, hana: Client, product: string;
const HANA = 'it.admin@health.example', id: Record<string, string> = {}, lic: Record<string, string> = {}, files: Record<string, string> = {};
const text = async (c: Client, path: string) => (await c.request(path)).text();
const one = async (q: Promise<unknown>) => (await q as { v: string }[])[0]!.v;

async function hook(type: string, object: Record<string, unknown>) {
  const ev = await fake.event(type, object);
  await receiveStripeWebhook(sql, config, ev.body, ev.signature, false);
  await drainJobs({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} }, 10);
}
/** Finish the Stripe page that a redirect points to. */
async function payAt(url: string, email: string) { const s = /cs_[A-Za-z0-9_]+/.exec(url)![0]; fake.completeSession(s, { email }); await hook('checkout.session.completed', fake.publicSession(s)); }
/** Buy in the store with a browser. */
async function buy(c: Client, email: string, organisation: string): Promise<void> {
  const page = '/store/products/custodia', html = await text(c, page), field = (n: string) => new RegExp(`name="${n}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? '';
  const res = await c.request('/checkout', { method: 'POST', form: { _csrf: field('_csrf'), sku: field('sku'), currency: 'aud', quantity: '1', idempotencyKey: field('idempotencyKey'), partnerCode: field('partnerCode'), email, name: 'Buyer', businessName: organisation, country: 'AU' } });
  await payAt(res.headers.get('location')!, email);
}
/** Apply, be approved, accept the agreement: all through the pages. */
async function partner(kind: string, name: string, email: string): Promise<{ c: Client; id: string }> {
  const { c } = await signIn(env, sql, config, email, { mfa: true });
  const pid = /partner\/(cus_[^?]+)\?ok=/.exec(await submit(c, '/portal/partner-application', '/portal/partner-application', { organisation: 'new', name, country: 'AU', kind, supportEmail: `help@${email.split('@')[1]}`, about: 'We help hospitals.' }))![1]!;
  const agreement = await one(owner`SELECT id AS v FROM partner_agreements WHERE kind = ${kind} ORDER BY version DESC LIMIT 1`);
  if (await one(owner`SELECT status AS v FROM partner_agreements WHERE id = ${agreement}`) === 'draft') expect(await submit(staff, '/admin/partners/agreements', `/admin/partners/agreements/${agreement}/publish`)).toMatch(/published/);
  expect(await submit(staff, `/admin/partners/${pid}`, `/admin/partners/${pid}/decision`, { decision: 'approve', reason: 'Checked' })).toMatch(/approved/);
  const at = `/portal/partner/${pid}/agreement`;
  expect(await submit(c, at, at, { agreementId: agreement, agree: 'yes', name: 'The Director' })).toMatch(/ok=/);
  return { c, id: pid };
}
async function join(p: { c: Client; id: string }) {
  await submit(p.c, `/portal/partner/${p.id}`, `/portal/partner/${p.id}/invitations`, { email: HANA, organisationName: 'Health' });
  const inv = /invitations\/(piv_\w+)\/accept/.exec(await text(hana, '/portal/invitations'))![1]!;
  expect(await submit(hana, '/portal/invitations', `/portal/invitations/${inv}/accept`, { organisation: id.health! })).toMatch(/ok=/);
}
const order = async (p: { c: Client; id: string }) => {
  const form = `/portal/partner/${p.id}/orders/new`, key = /name="idempotencyKey" value="([^"]+)"/.exec(await text(p.c, form))![1]!;
  const to = await submit(p.c, form, `/portal/partner/${p.id}/orders`, { customerId: id.health!, offer: 'custodia|70000', quantity: '1', payment: 'terms', reference: 'WHOLESALE-REF', idempotencyKey: key });
  const oid = /orders\/(por_\w+)/.exec(to)![1]!;
  return { oid, licence: await one(owner`SELECT l.id AS v FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id JOIN purchase_lines pl ON pl.id = e.purchase_line_id JOIN partner_orders o ON o.purchase_id = pl.purchase_id WHERE o.id = ${oid}`) };
};
let kim: { c: Client; id: string }, bo: { c: Client; id: string }, rae: { c: Client; id: string }, sal: { c: Client; id: string }, aOrder: string;

beforeAll(async () => {
  let url: string;
  ({ sql: owner, drop, url } = await freshDatabase());
  const runtime = new URL(url); [runtime.username, runtime.password] = inject('pgRuntimeAuth').split(':') as [string, string];
  const base = testEnv({ PARTNERS_ENABLED: 'true' });
  fake = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  env = httpEnv(runtime.href, { ...base, STRIPE_API_BASE: fake.url, MAIL_TRANSPORT: 'disabled' });
  config = loadConfig(env);
  sql = createSql(runtime.href, { max: 8 });
  stripe = new StripeClient({ secretKey: fake.secretKey, apiVersion: 'v', baseUrl: fake.url });
  const cu = await seedServerProduct(owner, config, superActor());
  await pricedOffer(owner, superActor(), 'custodia', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  product = cu.productId;
  staff = await signInStaff(env, sql, config);
});
afterAll(async () => { await fake?.stop(); await sql?.end({ timeout: 5 }); await drop?.(); });

describe('Department of Health', () => {
  it('buys directly first, with one shared administrator', async () => {
    expect(await one(sql`SELECT current_user::text AS v`)).toBe('repass_runtime');
    await buy(new Client(env), HANA, 'Department of Health');
    id.health = await one(owner`SELECT id AS v FROM customers WHERE billing_email = ${HANA}`);
    lic.direct = await one(owner`SELECT l.id AS v FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id WHERE e.customer_id = ${id.health!}`);
    await person(owner, HANA);
    hana = (await signIn(env, sql, config, HANA, { mfa: true })).c;
  });
  it('two resellers sign up, get rates and an account, and are accepted by Health', async () => {
    kim = await partner('reseller', 'Biz IT Solutions', 'kim@bizit.example'); bo = await partner('reseller', 'West MSP', 'bo@west.example');
    expect(await submit(staff, '/admin/partners/rates', '/admin/partners/rates', { kind: 'reseller', productId: product, percent: '30' })).toMatch(/ok=|msg=|saved/i);
    for (const p of [kim, bo]) {
      expect(await submit(staff, `/admin/partners/${p.id}`, `/admin/partners/${p.id}/terms`, { termsDays: '30', creditLimit: '5000.00' })).toMatch(/saved/i);
      await join(p);
    }
    expect(await owner`SELECT 1 FROM customers WHERE billing_email = ${HANA}`).toHaveLength(1); // still one organisation
  });
  it('each reseller supplies a licence, and Health sees them all under one sign-in', async () => {
    const a = await order(kim), b = await order(bo);
    [lic.a, lic.b, aOrder] = [a.licence, b.licence, a.oid];
    const html = await text(hana, '/portal');
    for (const l of [lic.direct, lic.a, lic.b]) expect(html).toContain(l);
    for (const s of ['Bought directly from RePass Cloud', 'Supplied by Biz IT Solutions', 'Supplied by West MSP']) expect(html).toContain(s);
    expect(html).not.toMatch(/WHOLESALE-REF|770\.00|700\.00/);
    for (const [k, l] of Object.entries(lic)) { const f = await hana.request(`/portal/licenses/${l}/file`); expect(f.status).toBe(200); files[k] = await f.text(); }
  });
  it('by default each reseller sees only what it supplied', async () => {
    for (const [p, own, others] of [[kim, lic.a, [lic.direct, lic.b, 'West MSP']], [bo, lic.b, [lic.direct, lic.a, 'Biz IT']]] as const) {
      const html = await text(p.c, `/portal/partner/${p.id}/customers/${id.health}`);
      expect(html).toContain(own);
      expect(html).not.toMatch(/You, <a href="mailto:/); // not our address next to its own name
      for (const o of others) expect(html).not.toContain(o);
    }
    expect((await kim.c.request(`/portal/licenses/${lic.b}/file`)).status).not.toBe(200);
  });
  it('Health opens one region to West MSP, and everything to Biz IT, without showing money or rivals', async () => {
    expect(await submit(hana, '/portal/access', `/portal/access/${id.health}/units`, { name: 'Western Australia' })).toMatch(/ok=/);
    const unit = await one(owner`SELECT id AS v FROM organisation_units`);
    expect(await submit(hana, '/portal', `/portal/licenses/${lic.direct}/unit`, { unitId: unit })).toMatch(/ok=/);
    const ask = async (p: { c: Client; id: string }, scope: string, level: string, allow: Record<string, string>) => {
      const at = `/portal/partner/${p.id}/customers/${id.health}`;
      expect(await submit(p.c, at, `${at}/access`, { scope, level, reason: 'Help desk' })).toMatch(/ok=/);
      const g = await one(owner`SELECT id AS v FROM access_grants WHERE status = 'requested'`);
      expect(await submit(hana, '/portal/access', `/portal/access/grants/${g}/approve`, { level, ...allow })).toMatch(/ok=/);
      return text(p.c, at);
    };
    const west = await ask(bo, 'unit', 'view', { scope: 'unit', unitId: unit });
    expect(west).toContain(lic.direct); expect(west).not.toContain(lic.a);
    const biz = await ask(kim, 'organisation', 'support', { scope: 'organisation', days: '90' });
    for (const l of [lic.direct, lic.a, lic.b]) expect(biz).toContain(l);
    expect(biz).not.toMatch(/West MSP|help@west|1,?100\.00/);
    const theirInvoice = await one(owner`SELECT i.id AS v FROM customer_invoices i WHERE i.customer_id = ${bo.id}`);
    expect((await kim.c.request(`/portal/invoices/${theirInvoice}.pdf`)).status).not.toBe(200);
    expect((await kim.c.request(`/portal/licenses/${lic.b}/file`)).status).toBe(200); // support means it may download
  });
  it('suspending Biz IT stops it at once and changes nothing for Health or West MSP', async () => {
    expect(await submit(staff, `/admin/partners/${kim.id}`, `/admin/partners/${kim.id}/decision`, { decision: 'suspend', reason: 'Checking' })).toMatch(/suspended/);
    expect(await text(kim.c, `/portal/partner/${kim.id}/customers/${id.health}`)).not.toContain(lic.a);
    for (const l of Object.values(lic)) expect((await kim.c.request(`/portal/licenses/${l}/file`)).status).not.toBe(200);
    expect(await text(bo.c, `/portal/partner/${bo.id}/customers/${id.health}`)).toContain(lic.b);
    expect(await submit(staff, `/admin/partners/${kim.id}`, `/admin/partners/${kim.id}/decision`, { decision: 'reinstate', reason: 'Fine' })).toMatch(/approved/);
  });
  it('Health takes back the region, and moves one licence\'s support from Biz IT to West MSP', async () => {
    const g = await one(owner`SELECT id AS v FROM access_grants WHERE partner_id = ${bo.id} AND status = 'active'`);
    expect(await submit(hana, '/portal/access', `/portal/access/grants/${g}/revoke`)).toMatch(/ok=/);
    expect(await text(bo.c, `/portal/partner/${bo.id}/customers/${id.health}`)).not.toContain(lic.direct);
    expect(await submit(hana, '/portal/access', `/portal/access/${id.health}/move`, { duty: 'support', to: bo.id, licenseIds: lic.a!, reason: 'Closer to us' })).toMatch(/ok=/);
    expect(await text(bo.c, `/portal/partner/${bo.id}/customers/${id.health}`)).toContain(lic.a);
    expect(await text(kim.c, `/portal/partner/${kim.id}/orders/${aOrder}`)).toMatch(/WHOLESALE-REF/); // the sale stays with Biz IT
  });
  it('Biz IT leaves for good: every licence file is the same, and what it owes is still collected', async () => {
    expect(await submit(staff, `/admin/partners/${kim.id}`, `/admin/partners/${kim.id}/decision`, { decision: 'terminate', reason: 'Contract ended' })).toMatch(/terminated/);
    for (const [k, l] of Object.entries(lic)) expect(JSON.parse(await text(hana, `/portal/licenses/${l}/file`))).toEqual(JSON.parse(files[k]!));
    expect(await owner`SELECT 1 FROM entitlements WHERE customer_id = ${id.health!} AND status <> 'active'`).toHaveLength(0);
    expect(await text(kim.c, `/portal/partner/${kim.id}`)).toMatch(/770\.00/);
    expect(await submit(staff, `/admin/partners/${kim.id}`, `/admin/partner-orders/${aOrder}/payments`, { partnerId: kim.id, currency: 'aud', amount: '770.00', reference: 'BANK 1' })).toMatch(/recorded/i);
    expect(await text(kim.c, `/portal/partner/${kim.id}`)).not.toMatch(/770\.00/);
  });
});

describe('referral and sales partners', () => {
  it('bring direct sales: we invoice the customer, and they earn their own rate', async () => {
    rae = await partner('referral', 'Rae Referrals', 'rae@refer.example'); sal = await partner('sales', 'Sal Sales', 'sal@sales.example');
    for (const [kind, percent] of [['referral', '10'], ['sales', '25']] as const) await submit(staff, '/admin/partners/rates', '/admin/partners/rates', { kind, productId: product, percent });
    for (const [p, email, due] of [[rae, 'clinic@one.example', '100.00'], [sal, 'clinic@two.example', '250.00']] as const) {
      const link = /href="[^"]*(\/r\/[A-Z2-9]{8})"/.exec(await text(p.c, `/portal/partner/${p.id}/commissions`))![1]!;
      const shop = new Client(env); await shop.request(link);
      await buy(shop, email, 'A Clinic');
      const mine = await text(p.c, `/portal/partner/${p.id}/commissions`);
      expect(mine).toContain(due); expect(mine).not.toMatch(/clinic|A Clinic/i);
      const [inv] = await owner<{ billing_email: string; snapshot: { total: number } }[]>`SELECT c.billing_email, i.snapshot FROM customer_invoices i JOIN customers c ON c.id = i.customer_id WHERE c.billing_email = ${email}`;
      expect(inv!.snapshot.total).toBe(110000); // the customer pays the full price to us
    }
  });
  it('none of the partner kinds can use another kind\'s tools', async () => {
    expect((await rae.c.request(`/portal/partner/${rae.id}/orders/new`)).headers.get('location') ?? '').toMatch(/err=|^$/);
    expect(await submit(rae.c, `/portal/partner/${rae.id}`, `/portal/partner/${rae.id}/orders`, { customerId: id.health!, offer: 'custodia|70000', quantity: '1', payment: 'terms', idempotencyKey: 'referral-cannot-order' })).toMatch(/err=/);
    expect(await owner`SELECT 1 FROM partner_orders WHERE partner_id = ${rae.id}`).toHaveLength(0);
  });
});

describe('afterwards', () => {
  it('the books agree', async () => {
    // Every delivered order has one licence, one invoice for the same total, and the reseller is the payer.
    const rows = await owner<{ total: number; invoiced: number; licences: number; payer: boolean }[]>`
      SELECT o.total, (i.snapshot->>'total')::bigint AS invoiced, i.customer_id = o.partner_id AS payer, (SELECT count(*)::int FROM entitlements e JOIN purchase_lines pl ON pl.id = e.purchase_line_id WHERE pl.purchase_id = o.purchase_id AND e.customer_id = o.customer_id AND e.supplied_by = o.partner_id) AS licences
      FROM partner_orders o JOIN customer_invoices i ON i.partner_order_id = o.id AND i.kind <> 'refund'`;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toEqual({ total: 77000, invoiced: 77000, licences: 1, payer: true });
    expect(await owner`SELECT 1 FROM operator_alerts WHERE resolved_at IS NULL`).toHaveLength(0);
  });
  it('the audit log says who did what, and holds no address, key or token', async () => {
    const rows = await owner<{ action: string; detail: unknown }[]>`SELECT action, detail FROM audit_events`;
    for (const a of ['partner.approve', 'partner.suspend', 'partner.terminate', 'licence.support_moved', 'partner.payment_recorded', 'commission.recorded']) expect(rows.map((r) => r.action)).toContain(a);
    expect(JSON.stringify(rows.map((r) => r.detail))).not.toMatch(/@[a-z]+\.example/);
  });
  it('the daily jobs run with the same limited role', async () => {
    await dailyTick({ sql, config, stripe, mail: new DisabledTransport(), log: () => {} });
    expect(await lastEmail(sql, config, 'partner_ended')).toBeTruthy();
  });
});
