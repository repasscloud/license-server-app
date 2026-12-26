// Every portal route that names a record, tried by people who have no right to it (#120). The routes come from the app itself, so a new
// one cannot be forgotten. Each form is also sent by the person it belongs to and must work there: otherwise a refusal proves nothing.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import { createSql, type Sql } from '../../src/db/client.ts';
import { partnerUi } from '../../src/http/partner-ui.tsx';
import { portalUi } from '../../src/http/portal-ui.tsx';
import { StripeClient } from '../../src/integrations/stripe.ts';
import type { Actor } from '../../src/services/actor.ts';
import { commissionSummary } from '../../src/services/commissions.ts';
import { grantEntitlements } from '../../src/services/entitlements.ts';
import * as grants from '../../src/services/grants.ts';
import { createUnit, inviteCustomer } from '../../src/services/organisations.ts';
import * as accounts from '../../src/services/partner-accounts.ts';
import * as orders from '../../src/services/partner-orders.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { freshDatabase } from '../helpers/db.ts';
import { seedProduct, seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, organisation, person, pricedOffer, relate, signIn, supply } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, baseUrl: string, server: postgres.Sql;
let hana: Actor, kim: Actor, bo: Actor, otto: Actor, rae: Actor;
const id: Record<string, string> = {}, admin = superActor();
const people: Record<string, { cookies: Map<string, string>; csrf: string }> = {};
/** Words that only appear on a page when it shows something of Health or MSP A. */
const SECRET = /Department of Health|Kim IT|hana@health|kim@kim|PO-SECRET|Custodia 1|770\.00|700\.00|new@client/;

type Route = { method: string; path: string };
const routes: Route[] = [...new Map([...partnerUi.routes, ...portalUi.routes].filter((r) => ['GET', 'POST'].includes(r.method) && !r.path.includes('*') && r.path.includes(':')).map((r) => [`${r.method} ${r.path}`, { method: r.method, path: r.path }])).values()];

/** Who each form belongs to, the form that works for them, and what must be true first. */
interface Rightful { who: 'hana' | 'kim' | 'newcomer'; form?: () => Record<string, string>; ids?: Record<string, () => string>; first?: (db: Sql) => Promise<unknown>; /** The answer when it needs Stripe, which is not here. */ otherwise?: RegExp }
const reason = { reason: 'Because of a new help desk' };
const POSTS: Record<string, Rightful> = {
  '/partner/:pid/agreement': { who: 'kim', form: () => ({ agree: 'yes', agreementId: id.agreement!, name: 'Kim Lee' }), first: async (db) => {
    await db`ALTER TABLE partner_agreement_acceptances DISABLE TRIGGER USER`; await db`DELETE FROM partner_agreement_acceptances WHERE partner_id = ${id.A!}`; } },
  '/partner/:pid/orders': { who: 'kim', form: () => ({ customerId: id.health!, offer: 'server|70000', quantity: '1', payment: 'terms', idempotencyKey: 'one-more-order-key' }) },
  '/partner/:pid/orders/:oid/cancel': { who: 'kim', ids: { ':oid': () => id.unpaid! } },
  '/partner/:pid/orders/:oid/return': { who: 'kim', form: () => ({ ...reason, removed: 'on' }) },
  '/partner/:pid/invitations': { who: 'kim', form: () => ({ email: 'someone@else.example', organisationName: 'Someone' }) },
  '/partner/:pid/invitations/:id/cancel': { who: 'kim' },
  '/partner/:pid/customers/:cid/access': { who: 'kim', form: () => ({ scope: 'organisation', level: 'manage', ...reason }), first: (db) => db`UPDATE access_grants SET status = 'rejected' WHERE status = 'requested'` },
  '/partner/:pid/customers/:cid/end': { who: 'kim', form: () => reason },
  '/access/:cid/units': { who: 'hana', form: () => ({ name: 'Tasmania' }) },
  '/access/:cid/supplied/:rel': { who: 'hana', form: () => ({ level: 'view' }) },
  '/access/:cid/move': { who: 'hana', form: () => ({ duty: 'support', to: 'direct', licenseIds: `${id.server},${id.device}`, ...reason }) },
  '/access/:cid/end/:rel': { who: 'hana', form: () => reason },
  '/access/:cid/returns/:id': { who: 'hana', ids: { ':id': () => 'prr_waiting' }, form: () => ({ decision: 'approve', removed: 'on' }), first: (db) => db`
    INSERT INTO partner_returns (id, order_id, partner_id, status, reason, refund, off, credit, cost, requested_by, in_time, customer_asked_at)
    VALUES ('prr_waiting', ${id.order!}, ${id.A!}, 'customer', 'Too big', 0, 77000, 0, 0, 'kim', true, now())` },
  '/access/grants/:id/approve': { who: 'hana', form: () => ({ scope: 'organisation', level: 'manage', days: '30' }) },
  '/access/grants/:id/reject': { who: 'hana' },
  '/access/grants/:id/revoke': { who: 'hana', ids: { ':id': () => id.active! } },
  '/licenses/:id/unit': { who: 'hana', form: () => ({ unitId: id.unit! }) },
  '/licenses/:id/reveal-key': { who: 'hana' },
  '/licenses/:id/rotate-key': { who: 'hana' },
  '/activations/:id/release': { who: 'hana' },
  '/customers/:id/members': { who: 'hana', form: () => ({ email: 'more@health.example', role: 'admin' }) },
  '/customers/:id/members/:userId/remove': { who: 'hana', ids: { ':userId': () => id.nina! } },
  '/customers/:id/billing': { who: 'hana', otherwise: /billing|Stripe|payment|subscription/i },
  '/invitations/:id/accept': { who: 'newcomer', form: () => ({ organisation: 'new', name: 'New Client', country: 'AU' }) },
  '/invitations/:id/decline': { who: 'newcomer' },
};

/** Put Health's and MSP A's records in a route. An unknown parameter fails the test, so a new route must be added here. */
function fill(path: string, partner = id.A!): string {
  const of: Record<string, string> = {
    ':pid': partner, ':cid': id.health!, ':oid': id.order!, ':rel': id.relationship!, ':file': `${id.invoice}.pdf`,
    ':id': path.includes('/invitations/') ? id.invitation! : path.startsWith('/access/grants') ? id.grant! : path.startsWith('/licenses') ? id.device! : path.startsWith('/activations') ? id.activation! : path.startsWith('/customers') ? id.health! : '',
    ...Object.fromEntries(Object.entries(POSTS[path]?.ids ?? {}).map(([k, v]) => [k, v()])),
  };
  return `/portal${path.replace(/:[a-zA-Z]+/g, (p) => { if (!of[p]) throw new Error(`Say what ${p} is in ${path}`); return of[p]; })}`;
}
/** Everything stored, except what any visit writes. */
async function stored(db: Sql): Promise<Record<string, string>> {
  const skip = ['auth_sessions', 'auth_challenges', 'rate_limit_buckets', 'audit_events', 'schema_migrations', 'portal_users'];
  const tables = await db<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'`;
  return Object.fromEntries(await Promise.all(tables.filter((x) => !skip.includes(x.t)).map(async ({ t }) => [t, (await db.unsafe<{ h: string }[]>(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM "${t}" x`))[0]!.h] as const)));
}
/** Work on a copy of the prepared database, so that no attempt affects another. */
async function onCopy<T>(fn: (db: Sql, as: (who: string) => Client) => Promise<T>): Promise<T> {
  const name = `repass_c_${Math.random().toString(36).slice(2, 10)}`, url = new URL(baseUrl);
  await server.unsafe(`CREATE DATABASE ${name} TEMPLATE ${url.pathname.slice(1)}`);
  url.pathname = `/${name}`;
  const db = createSql(url.href, { max: 6 });
  try {
    return await fn(db, (who) => { const c = new Client({ ...env, DATABASE_URL: url.href }); c.cookies = new Map(people[who]!.cookies); return c; });
  } finally {
    await db.end({ timeout: 5 });
    await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
}
async function send(c: Client, who: string, r: Route, partner?: string): Promise<{ refused: boolean; leak: string | null; said: string }> {
  const res = await c.request(fill(r.path, partner), r.method === 'GET' ? {} : { method: 'POST', form: { _csrf: people[who]!.csrf, ...POSTS[r.path]!.form?.() } });
  const to = decodeURIComponent(res.headers.get('location') ?? '').replaceAll('+', ' '), body = await res.text();
  return { refused: res.status >= 400 || /[?&]err=/.test(to) || /\/portal\/(login|mfa)/.test(to), leak: SECRET.exec(`${to} ${body}`)?.[0] ?? null, said: `${res.status} ${to}` };
}
/** Try routes as someone else. Returns what went wrong: allowed, shown or changed. */
async function attack(who: string, list: Route[], partner?: string): Promise<string[]> {
  const wrong: string[] = [];
  const judge = (r: Route, a: Awaited<ReturnType<typeof send>>) => { if (!a.refused || a.leak) wrong.push(`${r.method} ${r.path}: ${a.refused ? '' : 'allowed'} ${a.leak ? `shows ${a.leak}` : ''} (${a.said})`); };
  await onCopy(async (db, as) => {
    const before = await stored(db), c = as(who);
    for (const r of list.filter((x) => !POSTS[x.path]?.first)) judge(r, await send(c, who, r, partner));
    const after = await stored(db);
    for (const t of Object.keys(before)) if (before[t] !== after[t]) wrong.push(`changed ${t}`);
  });
  for (const r of list.filter((x) => x.method === 'POST' && POSTS[x.path]?.first)) await onCopy(async (db, as) => {
    await POSTS[r.path]!.first!(db);
    const before = await stored(db);
    judge(r, await send(as(who), who, r, partner));
    const after = await stored(db);
    for (const t of Object.keys(before)) if (before[t] !== after[t]) wrong.push(`${r.path} changed ${t}`);
  });
  return wrong;
}

beforeAll(async () => {
  ({ sql, drop, url: baseUrl } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(baseUrl, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  const stripe = new StripeClient({ secretKey: 'sk_test_none', apiVersion: 'v', baseUrl: 'http://127.0.0.1:1' });
  const cu = await seedServerProduct(sql, config, admin), cd = await seedProduct(sql, config, admin);
  await pricedOffer(sql, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  await pricedOffer(sql, admin, 'desktop', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 3 }], 5000);
  await setPartnerRate(sql, admin, { kind: 'reseller', productId: cu.productId, percent: 30 });
  [hana, kim, bo, otto, rae] = await Promise.all(['hana@health.example', 'kim@kim.example', 'bo@bo.example', 'otto@other.example', 'rae@refer.example'].map((e) => person(sql, e))) as [Actor, Actor, Actor, Actor, Actor];
  id.health = await organisation(sql, 'Department of Health', hana); id.otto = await organisation(sql, 'Other Co', otto);
  id.A = await approvedPartner(sql, 'Kim IT', kim); id.B = await approvedPartner(sql, 'Bo Systems', bo); id.R = await approvedPartner(sql, 'Rae Referrals', rae, 'referral');
  await relate(sql, id.A, id.health);
  await accounts.setTerms(sql, admin, id.A, { termsDays: 30, creditLimit: null });
  id.unpaid = (await orders.placeOrder(sql, config, stripe, kim, id.A, { customerId: id.health, sku: 'server', unitAmount: 70000, quantity: 1, payment: 'terms', reference: 'PO-SECRET', idempotencyKey: 'health-order-key-0' })).orderId;
  for (const p of [id.A, id.B]) await accounts.setTerms(sql, admin, p, { termsDays: 30, creditLimit: 10_000_000 });
  id.relationship = (await sql<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${id.A}`)[0]!.id;
  id.order = (await orders.placeOrder(sql, config, stripe, kim, id.A, { customerId: id.health, sku: 'server', unitAmount: 70000, quantity: 1, payment: 'terms', reference: 'PO-SECRET', idempotencyKey: 'health-order-key-1' })).orderId;
  const o = await orders.getOrder(sql, config, kim, id.A, id.order);
  id.server = o.licence_ids[0]!; id.invoice = o.invoice_id!;
  id.device = (await grantEntitlements(sql, config, admin, { customerId: id.health, offerSku: 'desktop', reason: 'device' })).entitlements[0]!.licenseId;
  await supply(sql, id.device, id.A);
  id.activation = 'act_health_1';
  await sql`INSERT INTO activations (id, license_id, device_id, client_secret_hash, status) VALUES (${id.activation}, ${id.device}, ${'d'.repeat(64)}, ${'0'.repeat(64)}, 'active')`;
  id.unit = (await createUnit(sql, hana, id.health, 'Victoria') as unknown as { unitId?: string; id?: string }).unitId ?? (await sql<{ id: string }[]>`SELECT id FROM organisation_units`)[0]!.id;
  await grants.requestAccess(sql, config, kim, id.A, id.health, { scope: 'organisation', level: 'support', reason: 'Help desk' });
  id.active = (await sql<{ id: string }[]>`SELECT id FROM access_grants`)[0]!.id;
  await grants.approveAccess(sql, config, hana, id.active, { scope: 'licence', level: 'view', licenseIds: [id.server] });
  await grants.requestAccess(sql, config, kim, id.A, id.health, { scope: 'organisation', level: 'support', reason: 'Help desk' });
  id.grant = (await sql<{ id: string }[]>`SELECT id FROM access_grants WHERE status = 'requested'`)[0]!.id;
  const nina = await person(sql, 'nina@health.example'); id.nina = nina.id!;
  await sql`INSERT INTO customer_members (customer_id, portal_user_id, role) VALUES (${id.health}, ${nina.id}, 'member')`;
  await inviteCustomer(sql, config, kim, id.A, { email: 'new@client.example', organisationName: 'New Client' });
  id.invitation = (await sql<{ id: string }[]>`SELECT id FROM partner_invitations`)[0]!.id;
  id.agreement = (await sql<{ id: string }[]>`SELECT current_partner_agreement('reseller') AS id`)[0]!.id;
  await commissionSummary(sql, config, rae, id.R, false); // makes the code, which is not part of this test
  for (const [name, actor] of Object.entries({ hana, kim, bo, otto, rae, newcomer: await person(sql, 'new@client.example') })) {
    const { c } = await signIn(env, sql, config, actor.label, { mfa: true });
    people[name] = { cookies: new Map(c.cookies), csrf: await c.csrfFrom('/portal/access') };
  }
  const anon = new Client(env), csrf = await anon.csrfFrom('/portal/login');
  people.nobody = { cookies: new Map(anon.cookies), csrf };
  await sql.end({ timeout: 5 }); // a database can only be copied while nobody uses it
  server = postgres(inject('pgAdminUrl'), { max: 4, onnotice: () => {} });
});
afterAll(async () => { await server?.end(); await drop(); });

describe('the people it belongs to', () => {
  it('every form is listed here with its owner', () => {
    expect(routes.length).toBeGreaterThanOrEqual(34);
    expect(routes.filter((r) => r.method === 'POST').map((r) => r.path).sort()).toEqual(Object.keys(POSTS).sort());
  });
  it('can use every form, so the refusals below mean something', async () => {
    const wrong: string[] = [], list = routes.filter((r) => r.method === 'POST');
    // A few copies at a time.
    await Promise.all([0, 1, 2, 3].map(async (lane) => {
      for (const r of list.filter((_, i) => i % 4 === lane)) await onCopy(async (db, as) => {
        const p = POSTS[r.path]!;
        await p.first?.(db);
        const a = await send(as(p.who), p.who, r);
        if (p.otherwise ? !p.otherwise.test(a.said) || /not found/i.test(a.said) : a.refused) wrong.push(`${r.path}: ${a.said}`);
      });
    }));
    expect(wrong).toEqual([]);
  });
  it('can open every page', async () => {
    await onCopy(async (_db, as) => {
      for (const r of routes.filter((x) => x.method === 'GET')) {
        const who = r.path.startsWith('/licenses') ? 'hana' : 'kim';
        expect([r.path, (await as(who).request(fill(r.path))).status]).toEqual([r.path, 200]);
      }
    });
  });
});

describe('someone without a right to it: every route refuses, shows nothing and changes nothing', () => {
  for (const [who, title] of [['bo', 'another reseller'], ['rae', 'a referral partner'], ['otto', 'another customer'], ['nobody', 'someone who is not signed in']] as const)
    it(title, async () => expect(await attack(who, routes)).toEqual([]));
  it('another reseller, from inside its own workspace', async () => {
    // The routes that name a second record, and an order for an organisation that it does not work with.
    expect(await attack('bo', routes.filter((r) => /^\/partner\/:pid\/.*:/.test(r.path) || r.path === '/partner/:pid/orders' && r.method === 'POST'), id.B!)).toEqual([]);
  });
  it('the partner on the customer\'s side, and the customer on the partner\'s', async () => {
    const theirs = (who: string) => routes.filter((r) => r.method === 'POST' && POSTS[r.path]!.who !== who);
    for (const who of ['kim', 'hana']) expect((await attack(who, theirs(who).filter((r) => !(who === 'kim' && /^\/(licenses|activations)\//.test(r.path) && !r.path.endsWith('/unit'))))).map((x) => x.replace(/ shows .*/, '')).filter((x) => /allowed|changed/.test(x))).toEqual([]);
  });
  it('an invited person cannot bring in an organisation that they do not manage', async () => {
    await onCopy(async (db, as) => {
      const before = await stored(db);
      const res = await as('newcomer').request(fill('/invitations/:id/accept'), { method: 'POST', form: { _csrf: people.newcomer!.csrf, organisation: id.health! } });
      expect(decodeURIComponent(res.headers.get('location')!)).toMatch(/err=.*not found/i);
      expect(await stored(db)).toEqual(before);
    });
  });
  it('the customer never sees what the reseller paid', async () => {
    await onCopy(async (_db, as) => {
      expect((await as('hana').request(`/portal/invoices/${id.invoice}.pdf`)).headers.get('location')).toMatch(/err=/);
      expect(await (await as('hana').request('/portal')).text()).not.toMatch(/770\.00|700\.00|PO-SECRET/);
    });
  });
});
