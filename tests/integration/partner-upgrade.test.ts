// Upgrading a database from before the partner programme (#120): existing customers, licences and invoices stay exactly as they were, and
// the migrations alone give the Worker's limited role what it needs.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { migrate } from '../../scripts/lib/migrator.ts';
import type { Config, Env } from '../../src/config.ts';
import { createSql, type Sql } from '../../src/db/client.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { grantEntitlements } from '../../src/services/entitlements.ts';
import { moveDuty } from '../../src/services/handover.ts';
import * as accounts from '../../src/services/partner-accounts.ts';
import * as orders from '../../src/services/partner-orders.ts';
import { setPartnerRate } from '../../src/services/partner-rates.ts';
import { freshDatabase } from '../helpers/db.ts';
import { seedProduct, seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, organisation, person, pricedOffer, relate, signIn } from '../helpers/partners.ts';

const LAST_BEFORE = '0012', DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
let source: Sql, dropSource: () => Promise<void>, server: postgres.Sql, old: Sql, runtime: Sql, name: string, env: Env, config: Config, health: string, licences: string[], productId: string;
const files = new Map<string, unknown>(), admin = superActor(), EMAIL = 'hana@health.example';
let columns: Record<string, string[]>, before: Record<string, string>;

const rowsOf = async (db: Sql) => Object.fromEntries(await Promise.all(Object.entries(columns).map(async ([t, cols]) =>
  [t, (await db.unsafe<{ h: string }[]>(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM (SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${t}") x`))[0]!.h] as const)));
const download = async (c: Client, l: string) => { const r = await c.request(`/portal/licenses/${l}/file`); expect(r.status).toBe(200); return r.json(); };

beforeAll(async () => {
  // Real records, made by today's services...
  let url: string;
  ({ sql: source, drop: dropSource, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config;
  const cu = await seedServerProduct(source, config, admin), cd = await seedProduct(source, config, admin);
  productId = cu.productId;
  await pricedOffer(source, admin, 'server', [{ editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], 100000);
  await pricedOffer(source, admin, 'desktop', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 3 }], 5000);
  const hana = await person(source, EMAIL);
  health = await organisation(source, 'Department of Health', hana);
  licences = [];
  for (const offerSku of ['server', 'desktop']) licences.push((await grantEntitlements(source, config, admin, { customerId: health, offerSku, reason: 'before' })).entitlements[0]!.licenseId);
  const { c } = await signIn(httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' }), source, config, EMAIL);
  for (const l of licences) files.set(l, await download(c, l));

  // ...copied into a database that stops where the partner programme starts, with the roles it had then.
  server = postgres(inject('pgAdminUrl'), { max: 2, onnotice: () => {} });
  name = `repass_old_${Math.random().toString(36).slice(2, 10)}`;
  await server.unsafe(`CREATE DATABASE ${name}`);
  const oldUrl = new URL(url); oldUrl.pathname = `/${name}`;
  old = createSql(oldUrl.href, { max: 1 });
  const dir = mkdtempSync(join(tmpdir(), 'repass-old-'));
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql') && x.slice(0, 4) <= LAST_BEFORE)) copyFileSync(join(DIR, f), join(dir, f));
  await migrate(old as unknown as postgres.Sql, dir);
  rmSync(dir, { recursive: true });
  const has = new Set((await old<{ t: string }[]>`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'`).map((x) => x.t));
  const roles = readFileSync(fileURLToPath(new URL('../../sql/roles.sql', import.meta.url)), 'utf8').split('\n').filter((l) => !l.startsWith('\\') && !l.startsWith('--') && !l.includes(":'runtime_password'") && !/^SELECT format|^WHERE NOT EXISTS/.test(l)).join('\n')
    .replace(/^REVOKE (UPDATE|INSERT) ON ([\s\S]*?) FROM repass_runtime;/gm, (_, what: string, list: string) => { const known = list.split(',').map((x) => x.trim()).filter((x) => has.has(x)); return known.length ? `REVOKE ${what} ON ${known.join(', ')} FROM repass_runtime;` : ''; });
  await old.unsafe(roles);
  const cols = await old<{ t: string; c: string }[]>`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND x.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER' AND c.table_name <> 'schema_migrations' ORDER BY c.table_name, c.ordinal_position`;
  columns = {};
  for (const { t: table, c: col } of cols) (columns[table] ??= []).push(col);
  await old`SET session_replication_role = replica`; // copy in any order
  for (const [table, list] of Object.entries(columns)) {
    const q = list.map((x) => `"${x}"`).join(', ');
    await old.unsafe(`DELETE FROM "${table}"`);
    const rows = await source.unsafe<{ j: string }[]>(`SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]')::text AS j FROM (SELECT ${q} FROM "${table}") x`);
    await old.unsafe(`INSERT INTO "${table}" (${q}) OVERRIDING SYSTEM VALUE SELECT ${q} FROM jsonb_populate_recordset(NULL::"${table}", $1::text::jsonb)`, [rows[0]!.j]);
    for (const x of list) await old.unsafe(`SELECT setval(s::regclass, (SELECT coalesce(max("${x}"), 0) + 1 FROM "${table}")::bigint, false) FROM pg_get_serial_sequence('"${table}"', '${x}') s WHERE s IS NOT NULL`).catch(() => {});
  }
  await old`SET session_replication_role = DEFAULT`;
  before = await rowsOf(old);
  const run = new URL(oldUrl); [run.username, run.password] = inject('pgRuntimeAuth').split(':') as [string, string];
  runtime = createSql(run.href, { max: 4 });
  env = httpEnv(run.href, { ...t.env, MAIL_TRANSPORT: 'disabled' });
});
afterAll(async () => { await runtime?.end({ timeout: 5 }); await old?.end({ timeout: 5 }); await server?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await server?.end(); await dropSource?.(); });

it('keeps every existing row, and adds nothing to it but "bought directly"', async () => {
  expect(before.entitlements).toMatch(/^2:/); expect(before.audit_events).not.toMatch(/^0:/);
  const r = await migrate(old as unknown as postgres.Sql, DIR);
  expect(r.applied[0]).toMatch(/^0013_/);
  const templates = 'email_templates'; // new emails are added
  const after = await rowsOf(old);
  for (const t of Object.keys(before).filter((x) => x !== templates)) expect([t, after[t]]).toEqual([t, before[t]]);
  expect(await old`SELECT DISTINCT supplied_by, support_by, renewal_by, unit_id FROM entitlements`).toEqual([{ supplied_by: null, support_by: null, renewal_by: null, unit_id: null }]);
  expect((await migrate(old as unknown as postgres.Sql, DIR)).applied).toEqual([]); // a second run does nothing
});
it('an existing customer signs in and downloads exactly the same licences, with the programme on or off', async () => {
  for (const PARTNERS_ENABLED of ['false', 'true']) {
    const { c } = await signIn({ ...env, PARTNERS_ENABLED }, runtime, config, EMAIL);
    for (const l of licences) expect(await download(c, l)).toEqual(files.get(l));
    expect(await (await c.request('/portal')).text()).toContain('Department of Health');
  }
});
it('a partner can then work with that customer, using only what the migrations granted', async () => {
  expect((await runtime<{ u: string }[]>`SELECT current_user::text AS u`)[0]!.u).toBe('repass_runtime');
  const kim = await person(old, 'kim@kim.example'), hana = await person(old, EMAIL);
  const A = await approvedPartner(old, 'Kim IT', kim);
  await relate(old, A, health);
  await setPartnerRate(runtime, admin, { kind: 'reseller', productId, percent: 30 });
  await accounts.setTerms(runtime, admin, A, { termsDays: 30, creditLimit: 1_000_000 });
  const stripe = new StripeClient({ secretKey: 'x', apiVersion: 'v', baseUrl: 'http://127.0.0.1:1' });
  const o = await orders.placeOrder(runtime, config, stripe, kim, A, { customerId: health, sku: 'server', unitAmount: 70000, quantity: 1, payment: 'terms', idempotencyKey: 'upgraded-order-key' });
  expect(await orders.getOrder(runtime, config, kim, A, o.orderId)).toMatchObject({ state: 'delivered' });
  // Giving an old licence to a partner for support changes who helps, not the licence.
  await moveDuty(runtime, config, hana, health, { duty: 'support', to: A, licenseIds: [licences[0]!], reason: 'Help desk' });
  const { c } = await signIn(env, runtime, config, EMAIL);
  expect(await download(c, licences[0]!)).toEqual(files.get(licences[0]!));
});
