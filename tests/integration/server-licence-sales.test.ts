// Selling offline server licences end to end over HTTP: the Custodia catalogue CSV, publishing,
// checkout, webhook fulfilment, email, portal download, amendments, replacements and refunds.
// Real PostgreSQL; Stripe and MailerSend are test doubles.

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config, type Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { makeDeps } from '../../src/http/context.ts';
import { dailyTick, drainJobs } from '../../src/jobs/runner.ts';
import { base64UrlDecode, decodeUtf8, hexDecode } from '../../src/lib/encoding.ts';
import { parseCsv } from '../../src/lib/csv.ts';
import { dispatchEmails } from '../../src/services/email.ts';
import { importSigningKey, publishSigningKey, setKeyEligibility, setKeyTrust } from '../../src/services/signing-keys.ts';
import { STORE_CURRENCIES } from '../../src/services/catalogue.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeMailerSend, FakeStripe } from '../helpers/fake-providers.ts';
import { superActor, testEnv, VECTORS } from '../helpers/fixtures.ts';
import { bootstrapAdminToken, Client, httpEnv } from '../helpers/http.ts';

const CSV = readFileSync(new URL('../../docs/catalogue/custodia.csv', import.meta.url), 'utf8');
/** The same file as it was before the other currencies were priced. */
const AUD_ONLY = (() => {
  const { headers, rows } = parseCsv(CSV);
  const blank = (h: string, v: string) => (h.startsWith('_ls:price:') && h !== '_ls:price:aud' && v !== '0' ? '' : v);
  return [headers.join(','), ...rows.map((r) => headers.map((h) => `"${blank(h, r.values[h] ?? '').replaceAll('"', '""')}"`).join(','))].join('\n');
})();
let sql: Sql, drop: () => Promise<void>, env: Env, config: Config, stripe: FakeStripe, mail: FakeMailerSend, admin: Client, token: string;
const KEY = 'vector-p256';

async function api(method: string, path: string, json?: unknown) {
  const res = await admin.request(`/api/admin/v1${path}`, { method, json, token });
  return { status: res.status, body: (await res.json()) as any };
}
async function ok(method: string, path: string, json?: unknown) {
  const r = await api(method, path, json);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function withDeps<T>(fn: (d: ReturnType<typeof makeDeps>) => Promise<T>): Promise<T> {
  const d = makeDeps(env);
  try { return await fn(d); } finally { await d.sql.end(); }
}
const drain = () => withDeps(async (d) => { for (let i = 0; i < 5; i++) await drainJobs({ ...d, log: () => {} }, 10); });
const sendMail = () => withDeps((d) => dispatchEmails(d.sql, d.config, d.mail, 50));

async function webhook(type: string, object: Record<string, unknown>) {
  const ev = await stripe.event(type, object, {});
  expect((await admin.request('/webhooks/stripe', { method: 'POST', body: ev.body, headers: { 'stripe-signature': ev.signature, 'content-type': 'application/json' } })).status).toBe(200);
  await drain();
}
async function startCheckout(sku: string, email: string, businessName: string, quantity = 1) {
  const shopper = new Client(env);
  const csrf = await shopper.csrfFrom('/store/products/custodia');
  const res = await shopper.request('/checkout', { method: 'POST', form: { _csrf: csrf, sku, currency: 'aud', quantity: String(quantity), email, idempotencyKey: `ck_${crypto.randomUUID()}`, name: 'Jane Citizen', businessName, country: 'AU' } });
  return res.headers.get('location') ?? '';
}
/** Buy, pay and fulfil; returns the licence the customer ends up with. */
async function buy(sku: string, email: string, businessName: string, quantity = 1) {
  const session = (await startCheckout(sku, email, businessName, quantity)).split('/').pop()!;
  stripe.completeSession(session, { name: 'Jane Citizen', businessName, email });
  await webhook('checkout.session.completed', stripe.publicSession(session));
  const rows = await sql<{ id: string; purchase_id: string }[]>`
    SELECT l.id, pl.purchase_id FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id JOIN purchase_lines pl ON pl.id = e.purchase_line_id
    JOIN purchases p ON p.id = pl.purchase_id JOIN checkouts c ON c.id = p.checkout_id WHERE c.stripe_checkout_session_id = ${session}`;
  expect(rows).toHaveLength(1);
  return { session, licenseId: rows[0]!.id, purchaseId: rows[0]!.purchase_id };
}
const claims = async (id: string) => JSON.parse(decodeUtf8(base64UrlDecode((await ok('GET', `/licenses/${id}/file`)).payload))) as Record<string, unknown>;
const mailTo = (email: string, subject: RegExp) => mail.sent.filter((m) => m.to[0].email === email && subject.test(m.subject));

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv();
  stripe = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  mail = await new FakeMailerSend().start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: stripe.url, MAILERSEND_API_BASE: mail.url, MAIL_TRANSPORT: 'mailersend', MAILERSEND_API_TOKEN: 'mlsn.test', MAILERSEND_WEBHOOK_SECRET: 'mswhsec_test' });
  config = loadConfig(env);
  admin = new Client(env);
  ({ token } = await bootstrapAdminToken(sql, config, ['checkouts:read', 'products:read', 'products:write', 'prices:read', 'prices:write', 'stripe:sync', 'customers:read', 'customers:write', 'entitlements:read', 'entitlements:issue', 'entitlements:revoke', 'licenses:read', 'licenses:issue']));
});
afterAll(async () => { await stripe?.stop(); await mail?.stop(); await drop?.(); });

describe('the Custodia catalogue CSV', () => {
  it('imports the approved editions and prices as unpublished drafts', async () => {
    const p = await ok('POST', '/catalogue/imports', { csv: AUD_ONLY, fileName: 'custodia.csv' });
    expect(p.plan.rows.flatMap((r: any) => r.errors).concat(p.plan.entities.flatMap((e: any) => e.errors))).toEqual([]);
    expect(p.plan.rows.map((r: any) => [r.sku, r.warnings.some((w: string) => /no active price for USD, EUR/.test(w))])).toEqual([['custodia1-trial', false], ['custodia1-small-business', true], ['custodia1-business', true], ['custodia1-professional', true], ['custodia1-enterprise', true]]);
    await ok('POST', `/catalogue/imports/${p.id}/apply`, {});
    const rows = await sql<{ sku: string; status: string; users: number | null; unlimited_users: boolean; aud: number; tax_rate_bps: number | null }[]>`
      SELECT o.sku, o.status, c.concurrent_users_per_unit AS users, c.unlimited_users, pv.unit_amount AS aud, pv.tax_rate_bps
      FROM offers o JOIN offer_entitlement_components c ON c.offer_id = o.id JOIN price_versions pv ON pv.offer_id = o.id AND pv.currency = 'aud' ORDER BY pv.unit_amount`;
    expect(rows.map((r) => [r.sku, r.status, r.unlimited_users ? 'unlimited' : r.users, Number(r.aud), r.tax_rate_bps])).toEqual([
      ['custodia1-trial', 'draft', 5, 0, null], ['custodia1-small-business', 'draft', 5, 99900, 1000], ['custodia1-business', 'draft', 25, 249900, 1000],
      ['custodia1-professional', 'draft', 100, 499900, 1000], ['custodia1-enterprise', 'draft', 'unlimited', 999900, 1000]]);
    // Importing the same file again changes nothing.
    const again = await ok('POST', '/catalogue/imports', { csv: AUD_ONLY, fileName: 'custodia.csv' });
    expect(again.plan.rows.map((r: any) => r.action)).toEqual(Array(5).fill('unchanged'));
    const changed = await ok('POST', '/catalogue/imports', { csv: AUD_ONLY.replace('"25","no"', '"30","no"'), fileName: 'custodia.csv' });
    expect(changed.plan.rows[2].errors[0]).toMatch(/concurrent users per unit: licence server 25, CSV 30.*use a new SKU/);
  });

  it('cannot go on sale until every currency is priced and a trusted key can sign', async () => {
    const offers = (await ok('GET', '/offers')).data as Array<{ id: string; sku: string }>;
    const id = (sku: string) => offers.find((o) => o.sku === sku)!.id;
    const [m] = await sql<{ id: string; product_id: string }[]>`SELECT id, product_id FROM product_majors`;
    const early = await api('POST', `/offers/${id('custodia1-business')}/status`, { status: 'active' });
    expect(early.body.error.message ?? JSON.stringify(early.body)).toMatch(/not active.*no signing key.*missing USD, EUR/s);
    await ok('PATCH', `/products/${m!.product_id}`, { status: 'active' });
    await ok('PATCH', `/majors/${m!.id}`, { status: 'active' });
    await ok('POST', `/majors/${m!.id}/releases`, { version: '1.0.0', status: 'shipped', isMinimumSupported: true });
    const v = VECTORS.keys.find((k) => k.keyId === KEY)!;
    await importSigningKey(sql, config.signingKeks, superActor(), { keyId: KEY, algorithm: v.algorithm, privateKey: hexDecode(v.testOnlyPrivateSeedHex), origin: 'test_vector' });
    await publishSigningKey(sql, superActor(), KEY);
    await setKeyTrust(sql, superActor(), { keyId: KEY, productMajorId: m!.id, trustedSinceVersion: '1.0.0' });
    expect(JSON.stringify((await api('POST', `/offers/${id('custodia1-trial')}/status`, { status: 'active' })).body)).toMatch(/no signing key/);
    await setKeyEligibility(sql, superActor(), { keyId: KEY, productMajorId: m!.id, eligible: true });
    // The shipped file prices every currency, so turning on _ls:activate is all it needs.
    const filled = CSV.replaceAll(',public,no,', ',public,yes,');
    const p = await ok('POST', '/catalogue/imports', { csv: filled, fileName: 'custodia.csv' });
    expect(p.plan.rows.flatMap((r: any) => r.errors)).toEqual([]);
    await ok('POST', `/catalogue/imports/${p.id}/apply`, {});
    expect((await sql`SELECT 1 FROM offers WHERE status = 'active'`).length).toBe(5);
    expect(STORE_CURRENCIES.length).toBe(11);
  });

  it('shows what each licence will say before it is sold', async () => {
    const preview = async (sku: string) => (await ok('GET', `/offers/${(await ok('GET', '/offers')).data.find((o: any) => o.sku === sku).id}/licence-preview`)).data[0].claims;
    expect(await preview('custodia1-professional')).toMatchObject({ productId: 'custodia', edition: 'professional', maxConcurrentUsers: 100, perpetual: true });
    expect(await preview('custodia1-enterprise')).not.toHaveProperty('maxConcurrentUsers');
    expect(await preview('custodia1-trial')).toMatchObject({ perpetual: false, maxConcurrentUsers: 5, expiresAt: expect.any(String) });
    const page = await (await new Client(env).request('/store/products/custodia')).text();
    expect(page).toContain('5 users at once');
    expect(page).toContain('Unlimited users');
  });
});

describe('buying', () => {
  it('refuses before payment what could not be signed after it', async () => {
    const before = stripe.sessions.size;
    expect(await startCheckout('custodia1-business', 'a@bad.example', 'someone@bad.example')).not.toContain(stripe.url);
    await sql`UPDATE key_compatibilities SET eligible = false`;
    await startCheckout('custodia1-business', 'b@nokey.example', 'No Key Pty Ltd');
    await sql`UPDATE key_compatibilities SET eligible = true`;
    expect(stripe.sessions.size).toBe(before);
    expect(await sql`SELECT 1 FROM checkouts`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM customers`).toHaveLength(0);
  });

  it('delivers one licence, one email with install steps and a portal download, however often Stripe repeats itself', async () => {
    const b = await buy('custodia1-business', 'it@school.example', 'Example School');
    await webhook('checkout.session.completed', stripe.publicSession(b.session));
    await webhook('checkout.session.async_payment_succeeded', stripe.publicSession(b.session));
    expect(await sql`SELECT 1 FROM entitlements`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM activation_keys`).toHaveLength(0);
    expect(await claims(b.licenseId)).toMatchObject({ organisation: 'Example School', edition: 'business', maxConcurrentUsers: 25, perpetual: true });
    await sendMail();
    const [msg, extra] = mailTo('it@school.example', /licence is ready/);
    expect(extra).toBeUndefined();
    for (const body of [msg!.text, msg!.html]) {
      expect(body).toContain('25 concurrent users');
      expect(body).toContain('Custodia 1 Business'); // imported as "business"
      expect(body).toContain('Save the downloaded file as licence.json');
      expect(body).not.toMatch(/activation key/i);
    }
    const portal = new Client(env);
    const csrf = await portal.csrfFrom('/portal/login');
    await portal.request('/portal/login', { method: 'POST', form: { _csrf: csrf, email: 'it@school.example' } });
    await sendMail();
    const link = new URL(/https?:\/\/\S+token=\S+/.exec(mailTo('it@school.example', /sign-in/i)[0]!.text)![0]);
    const csrf2 = await portal.csrfFrom(link.pathname + link.search);
    await portal.request('/portal/auth/verify', { method: 'POST', form: { _csrf: csrf2, token: link.searchParams.get('token')! } });
    const page = await (await portal.request('/portal')).text();
    expect(page).toContain('Up to 25 people signed in at once');
    expect(page).toContain('Custodia 1 Business');
    expect(page).toContain('Save the downloaded file as licence.json');
    expect(page).not.toMatch(/rotate activation key|Current key ends/i);
    const file = await portal.request(`/portal/licenses/${b.licenseId}/file`);
    expect(file.headers.get('content-disposition')).toBe('attachment; filename="licence.json"');
    expect(((await file.json()) as any).format).toBe('repass-seats-v1');
    expect((await new Client(env).request(`/portal/licenses/${b.licenseId}/file`)).status).toBe(303);
  });

  it('support can follow an order by reference, email, licence or Stripe ID, without seeing the licence itself', async () => {
    const [o] = await sql<{ id: string; stripe_checkout_session_id: string }[]>`SELECT id, stripe_checkout_session_id FROM checkouts WHERE email = 'it@school.example' ORDER BY created_at LIMIT 1`;
    const r = await ok('GET', `/orders/${o!.id}`);
    expect(r.steps.map((x: any) => `${x.label} ${x.state}`)).toEqual(['Payment done', 'Licence done', 'Email done']);
    expect(r.licences).toHaveLength(1);
    expect(r.invoices).toHaveLength(1);
    expect(r.events.length).toBeGreaterThan(0);
    for (const q of [o!.id, 'IT@school.example', r.licences[0].license_id, o!.stripe_checkout_session_id]) expect((await ok('GET', `/orders?q=${encodeURIComponent(q)}`)).data.map((x: any) => x.id), q).toContain(o!.id);
    expect((await ok('GET', `/licenses?q=${o!.id}`)).data.map((x: any) => x.license_id)).toEqual([r.licences[0].license_id]);
    expect(JSON.stringify(r)).not.toMatch(/signature|payload|ciphertext|token=/i);
    expect((await api('GET', '/orders/chk_missing')).status).toBe(404);
  });

  it('5 users x 2 is one 10-user licence, in the name typed for this purchase', async () => {
    const [ep] = await sql<{ id: string }[]>`SELECT id FROM product_edition_policies WHERE edition_id = 'small-business'`;
    const o = await ok('POST', '/offers', { sku: 'custodia1-packs', name: 'Custodia 1 packs of five', kind: 'single', billing: 'one_time', maxQuantity: 20, components: [{ editionPolicyId: ep!.id, termType: 'perpetual', concurrentUsersPerUnit: 5, quantityScalesSeats: true }] });
    await ok('POST', `/offers/${o.id}/prices`, { activate: true, prices: STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: 100000 })) });
    await ok('POST', `/offers/${o.id}/status`, { status: 'active' });
    const b = await buy('custodia1-packs', 'it@school.example', 'Example School Annex', 2);
    expect(await claims(b.licenseId)).toMatchObject({ maxConcurrentUsers: 10, organisation: 'Example School Annex' });
    expect((await sql`SELECT organisation_name FROM customers WHERE billing_email = 'it@school.example'`)[0]!.organisation_name).toBe('Example School');
    // Changing the catalogue later never changes what was bought.
    await ok('POST', `/offers/${o.id}/status`, { status: 'archived' });
    await sql`UPDATE product_edition_policies SET display_name = 'renamed' WHERE id = ${ep!.id}`;
    const [snap] = await sql<{ name: string }[]>`SELECT s.snapshot->'edition'->>'displayName' AS name FROM entitlement_policy_snapshots s JOIN entitlements e ON e.policy_snapshot_id = s.id JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${b.licenseId}`;
    expect(snap!.name).toBe('small business');
    expect((await claims(b.licenseId)).maxConcurrentUsers).toBe(10);
  });

  it('an expired sign-in link says so and offers a new one, which works', async () => {
    const email = 'it@school.example', portal = new Client(env);
    const ask = async () => {
      await sql`DELETE FROM rate_limit_buckets`;
      await portal.request('/portal/login', { method: 'POST', form: { _csrf: await portal.csrfFrom('/portal/login'), email } });
      await sendMail();
      return new URL(/https?:\/\/\S+token=\S+/.exec(mailTo(email, /sign-in/i).at(-1)!.text)![0]);
    };
    const use = async (link: URL) => portal.request('/portal/auth/verify', { method: 'POST', form: { _csrf: await portal.csrfFrom(link.pathname + link.search), token: link.searchParams.get('token')! } });
    const old = await ask();
    await sql`UPDATE auth_challenges SET expires_at = now() - interval '1 minute' WHERE consumed_at IS NULL`;
    const refused = await use(old);
    expect(refused.status).toBe(401);
    expect(await refused.text()).toMatch(/expired[\s\S]*Request a new link/);
    expect((await use(await ask())).status).toBe(303);
  });

  it('a trial costs nothing, ends after 14 days and warns a week before', async () => {
    const b = await buy('custodia1-trial', 'try@school.example', 'Trial School');
    const c = await claims(b.licenseId);
    expect(Date.parse(c.expiresAt as string) - Date.parse(c.issuedAt as string)).toBe(14 * 86_400_000);
    await sql`UPDATE entitlements SET expires_at = now() + interval '6 days 12 hours' WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${b.licenseId})`;
    await withDeps((d) => dailyTick({ ...d, log: () => {} }));
    await sendMail();
    const [m] = mailTo('try@school.example', /licence ends on/);
    expect(m!.text).toContain('/store/products/custodia');
    expect(m!.text).not.toMatch(/Basic features|billing/);
  });
});

describe('after the sale', () => {
  it('more users, a longer term and a corrected name are audited and emailed; a perpetual or unlimited licence refuses nonsense', async () => {
    const b = await buy('custodia1-small-business', 'ops@firm.example', 'Frim Pty Ltd');
    await ok('POST', `/licenses/${b.licenseId}/amend`, { concurrentUsers: 8, reason: 'three extra users agreed' });
    await ok('POST', `/licenses/${b.licenseId}/reissue`, { organisationName: 'Firm Pty Ltd', reason: 'typo in name' });
    expect(await claims(b.licenseId)).toMatchObject({ licenseId: b.licenseId, maxConcurrentUsers: 8, organisation: 'Firm Pty Ltd' });
    await sendMail();
    expect(mailTo('ops@firm.example', /has been updated/).map((m) => /(up to 8 users at once|Firm Pty Ltd)/.exec(m.text)?.[1]).sort()).toEqual(['Firm Pty Ltd', 'up to 8 users at once']);
    expect((await api('POST', `/licenses/${b.licenseId}/amend`, { expiresAt: '2030-01-01', reason: 'no expiry' })).status).toBe(422);
    expect((await api('POST', `/licenses/${b.licenseId}/amend`, { concurrentUsers: 0, reason: 'none' })).status).toBe(422);
    expect((await api('POST', `/licenses/${b.licenseId}/reissue`, { organisationName: null, reason: 'blank name' })).status).toBe(422);
    expect((await sql`SELECT 1 FROM audit_events WHERE action = 'entitlement.amended'`).length).toBe(1);
  });

  it('an upgrade issues a new licence and revokes the old one; refunding the original flags the new one', async () => {
    const b = await buy('custodia1-business', 'up@grade.example', 'Upgrade Pty Ltd');
    const body = { offerSku: 'custodia1-enterprise', reason: 'upgrade agreed' };
    expect((await api('POST', `/licenses/${b.licenseId}/replace`, body)).status).toBe(412);
    const r = await ok('POST', `/licenses/${b.licenseId}/replace`, { ...body, confirm: b.licenseId });
    expect(await claims(r.licenseId)).toMatchObject({ edition: 'enterprise', organisation: 'Upgrade Pty Ltd' });
    expect((await api('GET', `/licenses/${b.licenseId}/file`)).status).toBe(403);
    expect((await ok('GET', `/licenses/${b.licenseId}`)).replaced_by_license_id).toBe(r.licenseId);
    expect((await api('POST', `/licenses/${b.licenseId}/replace`, { ...body, confirm: b.licenseId })).status).toBe(409);
    expect((await api('POST', `/licenses/${b.licenseId}/unrevoke`, { reason: 'oops, again', confirm: b.licenseId })).status).toBe(409);
    const s = stripe.sessions.get(b.session)!;
    const charge = stripe.charges.get(`ch_for_${s.payment_intent}`)!;
    Object.assign(charge, { refunded: true, amount_refunded: charge.amount });
    await webhook('charge.refunded', charge);
    const [e] = await sql<{ status: string; review_required: boolean; review_reason: string }[]>`SELECT e.status, e.review_required, e.review_reason FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${r.licenseId}`;
    expect(e).toMatchObject({ status: 'active', review_required: true });
    expect(e!.review_reason).toContain(b.licenseId);
  });

  it('at most one licence in a replacement history can be active, whichever is restored', async () => {
    const a = (await buy('custodia1-small-business', 'chain@firm.example', 'Chain Pty Ltd')).licenseId;
    const next = async (id: string, offerSku: string) => (await ok('POST', `/licenses/${id}/replace`, { offerSku, reason: 'upgrade agreed', confirm: id })).licenseId as string;
    const flip = (id: string, to: 'revoke' | 'unrevoke') => api('POST', `/licenses/${id}/${to}`, { reason: 'reversing an upgrade', confirm: id });
    const b = await next(a, 'custodia1-business');
    const c = await next(b, 'custodia1-enterprise');
    for (const id of [a, b]) expect((await flip(id, 'unrevoke')).body.error.message).toContain(c);
    expect((await flip(c, 'revoke')).status).toBe(200);
    expect((await flip(a, 'unrevoke')).status).toBe(200);
    for (const id of [b, c]) expect((await flip(id, 'unrevoke')).body.error.message).toContain(a);
    const again = await api('POST', `/licenses/${a}/replace`, { offerSku: 'custodia1-business', reason: 'second try', confirm: a });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain(b);
  });
});
