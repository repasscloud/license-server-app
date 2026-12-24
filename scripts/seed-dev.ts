// DEVELOPMENT FIXTURES ONLY. Seeds a local database with CurseDelete and Custodia on sale at made-up prices, and
// the PUBLIC test-vector signing keys (from LICENSING-SERVER-BRIEF.md §15.3). Refuses to run
// against a non-local host. Never run against staging/production.
//
//   DATABASE_URL=postgres://…@127.0.0.1/repass_dev SIGNING_KEK_V1=… APP_DATA_KEY_V1=… MACHINE_PEPPER=… node scripts/seed-dev.ts

import { readFileSync } from 'node:fs';
import type { SignatureAlgorithm } from '../src/crypto/algorithms.ts';
import { editionLabel } from '../src/lib/editions.ts';
import { parseCsv } from '../src/lib/csv.ts';
import { hexDecode } from '../src/lib/encoding.ts';
import * as catalogue from '../src/services/catalogue.ts';
import { importSigningKey, publishSigningKey, setKeyEligibility, setKeyTrust } from '../src/services/signing-keys.ts';
import { operatorDeps } from './lib/operator.ts';
import type { Actor } from '../src/services/actor.ts';

const url = new URL(process.env.DATABASE_URL ?? 'postgres://invalid');
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
  console.error('seed-dev only runs against a local database.');
  process.exit(1);
}
const vectors = JSON.parse(readFileSync(new URL('../tests/fixtures/v1-test-vectors.json', import.meta.url), 'utf8')) as { keys: Array<{ keyId: string; algorithm: SignatureAlgorithm; testOnlyPrivateSeedHex: string }> };
const { sql, config } = operatorDeps();
const all = ['products:read', 'products:write', 'prices:read', 'prices:write', 'signing_keys:manage', 'signing_keys:read_public'];
const actor: Actor = { type: 'admin', id: 'adm_seed', label: 'seed-dev', permissions: new Set(all), mfaAt: new Date() };
const prices = (aud: number) => ({ prices: catalogue.STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: aud, ...(currency === 'aud' && aud ? { taxRatePercent: 10, taxLabel: 'GST' } : {}) })) });
async function trust(keyId: string, productMajorId: string, since: string) {
  const k = vectors.keys.find((x) => x.keyId === keyId)!;
  await importSigningKey(sql, config.signingKeks, actor, { keyId, algorithm: k.algorithm, privateKey: hexDecode(k.testOnlyPrivateSeedHex), origin: 'test_vector', notes: 'PUBLIC TEST VECTOR — development only' });
  await publishSigningKey(sql, actor, keyId);
  await setKeyTrust(sql, actor, { keyId, productMajorId, trustedSinceVersion: since });
  await setKeyEligibility(sql, actor, { keyId, productMajorId, eligible: true });
}
const offer = async (input: Parameters<typeof catalogue.createOffer>[2]) => ((await catalogue.createOffer(sql, actor, input)) as unknown as { id: string }).id;
/** Editions, limits and AUD prices from docs/catalogue/custodia.csv; the same number stands in for the other currencies. */
async function seedCustodia() {
  const rows = parseCsv(readFileSync(new URL('../docs/catalogue/custodia.csv', import.meta.url), 'utf8')).rows.map((r) => (h: string) => r.values[`_ls:${h}`] ?? r.values[h] ?? '');
  const p = await catalogue.createProduct(sql, actor, { slug: 'custodia', name: 'Custodia', description: 'Self-hosted asset management for organisations that keep their data on their own server.' });
  await catalogue.updateProduct(sql, actor, p.id, { status: 'active' });
  const m = await catalogue.createMajor(sql, actor, { productId: p.id, majorVersion: 1, protocolId: 'repass-seats-v1', licenceFileNameTemplate: rows[0]!('major_licence_file_name'), installInstructions: rows[0]!('major_install_instructions') });
  await catalogue.updateMajor(sql, actor, m.id, { status: 'active' });
  await catalogue.upsertRelease(sql, actor, { productMajorId: m.id, version: '1.0.0', status: 'shipped', isMinimumSupported: true });
  await trust('vector-p256', m.id, '1.0.0');
  for (const v of rows) {
    const e = await catalogue.upsertEditionPolicy(sql, actor, { productMajorId: m.id, editionId: v('edition'), displayName: editionLabel(v('edition_name')), activationModel: 'concurrent_users', ownership: 'organisation' });
    const fixed = v('term') === 'fixed_term';
    const id = await offer({ sku: v('sku'), name: v('name'), description: v('description'), kind: 'single', billing: v('billing') as 'free' | 'one_time', components: [{ editionPolicyId: e.id,
      termType: fixed ? 'fixed_term' : 'perpetual', ...(fixed ? { termInterval: 'day' as const, termIntervalCount: Number(v('interval_count')) } : {}),
      ...(v('concurrent_users') === 'unlimited' ? { unlimitedUsers: true } : { concurrentUsersPerUnit: Number(v('concurrent_users')) }) }] });
    await catalogue.createPriceSet(sql, actor, id, { recurringInterval: null, ...prices(Number(v('price:aud'))) });
    await catalogue.setOfferStatus(sql, actor, id, 'active', false);
  }
}
try {
  const exists = await sql`SELECT 1 FROM products WHERE slug = 'cursedelete'`;
  if (exists.length) {
    console.log('Already seeded.');
  } else {
    const p = await catalogue.createProduct(sql, actor, { slug: 'cursedelete', name: 'CurseDelete', description: 'Secure deletion (development fixture)' });
    await catalogue.updateProduct(sql, actor, p.id, { status: 'active' });
    const m = await catalogue.createMajor(sql, actor, { productId: p.id, majorVersion: 2, protocolId: 'repass-v1', defaultTransferAllowance: 3 });
    await catalogue.updateMajor(sql, actor, m.id, { status: 'active' });
    await catalogue.upsertRelease(sql, actor, { productMajorId: m.id, version: '2.1.0', status: 'shipped', isMinimumSupported: true });
    const ep: Record<string, string> = {};
    for (const [ed, model, own] of [['community', 'none', 'individual'], ['education', 'none', 'institution'], ['business', 'device_seats', 'organisation'], ['enterprise', 'none', 'organisation']] as const) {
      ep[ed] = (await catalogue.upsertEditionPolicy(sql, actor, { productMajorId: m.id, editionId: ed, displayName: ed[0]!.toUpperCase() + ed.slice(1), activationModel: model, ownership: own })).id;
    }
    for (const k of vectors.keys.filter((x) => x.keyId !== 'vector-p256')) await trust(k.keyId, m.id, '2.1.0');
    {
      const id = await offer({ sku: 'cd2-community', name: 'CurseDelete 2 Community registration', kind: 'single', billing: 'free', components: [{ editionPolicyId: ep.community, termType: 'perpetual' }] });
      await catalogue.createPriceSet(sql, actor, id, { recurringInterval: null, ...prices(0) });
      await catalogue.setOfferStatus(sql, actor, id, 'active', false);
    }
    {
      const id = await offer({ sku: 'cd2-business-annual', name: 'CurseDelete 2 Business (annual, per seat)', kind: 'single', billing: 'recurring', maxQuantity: 100, components: [{ editionPolicyId: ep.business, termType: 'subscription', seatsPerUnit: 1, quantityScalesSeats: true }] });
      await catalogue.createPriceSet(sql, actor, id, { recurringInterval: 'year', ...prices(4900) });
      await catalogue.setOfferStatus(sql, actor, id, 'active', false);
    }
    {
      const id = await offer({ sku: 'cd2-enterprise', name: 'CurseDelete 2 Enterprise (perpetual)', kind: 'single', billing: 'one_time', components: [{ editionPolicyId: ep.enterprise, termType: 'perpetual' }] });
      await catalogue.createPriceSet(sql, actor, id, { recurringInterval: null, ...prices(99900) });
      await catalogue.setOfferStatus(sql, actor, id, 'active', false);
    }
    console.log('Seeded CurseDelete.');
  }
  if ((await sql`SELECT 1 FROM products WHERE slug = 'custodia'`).length) console.log('Custodia is already there.');
  else {
    await seedCustodia();
    console.log('Seeded Custodia.');
  }
  console.log('Prices are made up. Open /store; buying also needs a Stripe test key.');
} finally {
  await sql.end();
}
