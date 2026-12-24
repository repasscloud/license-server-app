// Launch rehearsal for Custodia, exactly as docs/runbooks/custodia-launch.md describes it: an empty
// database, a newly generated key, the catalogue CSV, publishing, buying every edition and the trial
// on the public pages, and downloading each licence from the portal with an emailed sign-in link.
// Only the admin API and public pages are used. Stripe and MailerSend are test doubles.
//
// Set CUSTODIA_REHEARSAL_DIR to keep the files; scripts/custodia-rehearsal.sh then installs them in a
// throwaway copy of Custodia that trusts the generated key.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadConfig, type Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { makeDeps } from '../../src/http/context.ts';
import { drainJobs } from '../../src/jobs/runner.ts';
import { signedBytes } from '../../src/crypto/envelope.ts';
import { parseCsv } from '../../src/lib/csv.ts';
import { base64UrlDecode, decodeUtf8 } from '../../src/lib/encoding.ts';
import { dispatchEmails } from '../../src/services/email.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeMailerSend, FakeStripe } from '../helpers/fake-providers.ts';
import { testEnv } from '../helpers/fixtures.ts';
import { bootstrapAdminToken, Client, httpEnv } from '../helpers/http.ts';

const CSV = readFileSync(new URL('../../docs/catalogue/custodia.csv', import.meta.url), 'utf8');
const KEY = 'rehearsal-p256';
const OUT = process.env.CUSTODIA_REHEARSAL_DIR;
let sql: Sql, drop: () => Promise<void>, env: Env, stripe: FakeStripe, mail: FakeMailerSend, admin: Client, token: string;

async function api(method: string, path: string, json?: unknown): Promise<any> {
  const res = await admin.request(`/api/admin/v1${path}`, { method, json, token });
  const body = await res.json();
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(body)}`);
  return body;
}
async function background() {
  const d = makeDeps(env);
  try {
    await drainJobs({ ...d, log: () => {} }, 20);
    await dispatchEmails(d.sql, d.config, d.mail, 50);
  } finally { await d.sql.end(); }
}
/** Tests run on test-double prices in the currencies that have no approved price yet. */
function csvWith(activate: 'yes' | 'no'): string {
  const { headers, rows } = parseCsv(CSV);
  return [headers.join(','), ...rows.map((r) => headers.map((h) => `"${h === '_ls:activate' ? activate : h.startsWith('_ls:price:') && !r.values[h] ? '100000' : (r.values[h] ?? '').replaceAll('"', '""')}"`).join(','))].join('\n');
}
async function importCsv(activate: 'yes' | 'no') {
  const p = await api('POST', '/catalogue/imports', { csv: csvWith(activate), fileName: 'custodia.csv' });
  expect([...p.plan.rows, ...p.plan.entities].flatMap((r: any) => r.errors)).toEqual([]);
  await api('POST', `/catalogue/imports/${p.id}/apply`, {});
}

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const base = testEnv();
  stripe = await new FakeStripe(base.STRIPE_WEBHOOK_SECRET as string).start();
  mail = await new FakeMailerSend().start();
  env = httpEnv(url, { ...base, STRIPE_API_BASE: stripe.url, MAILERSEND_API_BASE: mail.url, MAIL_TRANSPORT: 'mailersend', MAILERSEND_API_TOKEN: 'mlsn.test' });
  admin = new Client(env);
  ({ token } = await bootstrapAdminToken(sql, loadConfig(env), ['products:read', 'products:write', 'prices:read', 'prices:write', 'stripe:sync', 'signing_keys:read_public', 'signing_keys:manage', 'licenses:read', 'entitlements:issue', 'checkouts:read']));
});
afterAll(async () => { await stripe?.stop(); await mail?.stop(); await drop?.(); });

const licences: Record<string, unknown> = {};

it('goes from an empty database to every edition on sale', async () => {
  await api('POST', '/signing-keys', { algorithm: 'ECDSA-P256-SHA256', keyId: KEY });
  await api('POST', `/signing-keys/${KEY}/publish`, {});
  await importCsv('no');
  const product = await api('GET', `/products/${(await api('GET', '/products')).data[0].id}`);
  const major = product.majors[0].id as string;
  await api('PATCH', `/products/${product.id}`, { status: 'active' });
  await api('PATCH', `/majors/${major}`, { status: 'active' });
  await api('POST', `/majors/${major}/releases`, { version: '1.0.0', status: 'shipped', isMinimumSupported: true });
  await api('PUT', `/signing-keys/${KEY}/trust`, { productMajorId: major, trustedSinceVersion: '1.0.0' });
  await api('POST', `/signing-keys/${KEY}/eligibility`, { productMajorId: major, eligible: true });
  await importCsv('yes');
  const store = await (await new Client(env).request('/store')).text();
  expect(store).toContain('/store/products/custodia');
});

it.each([
  ['custodia1-trial', 'trial', 5], ['custodia1-small-business', 'small-business', 5], ['custodia1-business', 'business', 25],
  ['custodia1-professional', 'professional', 100], ['custodia1-enterprise', 'enterprise', null],
] as const)('%s: buy it, sign in by email and download a licence for the right number of users', async (sku, edition, users) => {
  const email = `${edition}@rehearsal.example`, organisation = `Rehearsal ${edition}`;
  const shopper = new Client(env);
  const csrf = await shopper.csrfFrom(`/store/products/custodia?sku=${sku}&currency=aud`);
  const res = await shopper.request('/checkout', { method: 'POST', form: { _csrf: csrf, sku, currency: 'aud', quantity: '1', email, idempotencyKey: `ck_rehearsal_${edition}_1`, name: 'Test Buyer', businessName: organisation, country: 'AU' } });
  const to = res.headers.get('location') ?? '';
  expect(to).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  const session = to.split('/').pop()!;
  stripe.completeSession(session, { name: 'Test Buyer', businessName: organisation, email });
  const ev = await stripe.event('checkout.session.completed', stripe.publicSession(session), {});
  expect((await admin.request('/webhooks/stripe', { method: 'POST', body: ev.body, headers: { 'stripe-signature': ev.signature, 'content-type': 'application/json' } })).status).toBe(200);
  await background();
  const order = (await api('GET', `/orders?q=${encodeURIComponent(email)}`)).data[0];
  expect((await api('GET', `/orders/${order.id}`)).steps.map((s: any) => s.state)).toEqual(['done', 'done', 'done']);

  const portal = new Client(env);
  await portal.request('/portal/login', { method: 'POST', form: { _csrf: await portal.csrfFrom('/portal/login'), email } });
  await background();
  const message = mail.sent.filter((m) => m.to[0].email === email && /sign-in/i.test(m.subject)).at(-1)!;
  const link = new URL(/https?:\/\/\S+token=\S+/.exec(message.text)![0]);
  await portal.request('/portal/auth/verify', { method: 'POST', form: { _csrf: await portal.csrfFrom(link.pathname + link.search), token: link.searchParams.get('token')! } });
  const href = /href="(\/portal\/licenses\/lic_\w+\/file)"/.exec(await (await portal.request('/portal')).text())![1]!;
  const file = await portal.request(href);
  expect(file.headers.get('content-disposition')).toBe('attachment; filename="licence.json"');
  const licence = (await file.json()) as any;
  const claims = JSON.parse(decodeUtf8(base64UrlDecode(licence.payload)));
  expect(claims).toMatchObject({ productId: 'custodia', edition, organisation, perpetual: edition !== 'trial' });
  expect(claims.maxConcurrentUsers ?? null).toBe(users);
  expect(licence.signatures.map((s: any) => s.keyId)).toEqual([KEY]);
  licences[edition] = licence;
});

it('raising a customer to 10 users gives a new file for the same licence', async () => {
  const id = (await api('GET', '/licenses?q=small-business@rehearsal.example')).data[0].license_id;
  await api('POST', `/licenses/${id}/amend`, { concurrentUsers: 10, reason: 'rehearsal upgrade' });
  const file = await api('GET', `/licenses/${id}/file`);
  expect(JSON.parse(decodeUtf8(base64UrlDecode(file.payload)))).toMatchObject({ licenseId: id, maxConcurrentUsers: 10 });
  licences['ten-users'] = file;
});

it('the exported public key is all Custodia needs to trust them', async () => {
  const [k] = (await api('GET', '/signing-keys/trusted-export')).data;
  expect(k).toMatchObject({ keyId: KEY, algorithm: 'ECDSA-P256-SHA256', spki: expect.any(String) });
  const { payload, signatures } = licences.business as any;
  const key = await crypto.subtle.importKey('spki', Buffer.from(k.spki, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  expect(signatures).toHaveLength(1);
  const signed = signedBytes('repass-seats-v1', base64UrlDecode(payload));
  expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, base64UrlDecode(signatures[0].signature) as Uint8Array<ArrayBuffer>, signed)).toBe(true);
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  for (const [name, licence] of Object.entries(licences)) writeFileSync(join(OUT, `${name}.json`), JSON.stringify(licence));
  writeFileSync(join(OUT, 'TrustedKeys.line.txt'), `new("${k.keyId}", "${k.spki}"),\n`);
});
