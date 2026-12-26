import { afterAll, beforeAll, expect, it } from 'vitest';
import { freshDatabase } from '../helpers/db.ts';
import { seedProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { newId } from '../../src/lib/ids.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import * as catalogue from '../../src/services/catalogue.ts';
import type { Sql } from '../../src/db/client.ts';

let sqlUrl: string, sql: Sql, drop: () => Promise<void>, client: Client, productId: string, majorId: string, policyId: string, offerId: string;
const actor = superActor();
beforeAll(async () => {
  const db = await freshDatabase(); sql = db.sql; sqlUrl = db.url; drop = db.drop;
  const { config, env } = testConfig(); client = new Client(httpEnv(db.url, env));
  const p = await seedProduct(sql, config, actor, 'curated');
  productId = p.productId; majorId = p.majorId; policyId = p.editions.community!;
  const offer = await catalogue.createOffer(sql, actor, { sku: 'curated-community', name: 'Community registration', kind: 'single', billing: 'free', components: [{ editionPolicyId: policyId, termType: 'perpetual' }] });
  offerId = String((offer as Record<string, unknown>).id);
  await catalogue.createPriceSet(sql, actor, offerId, { prices: catalogue.STORE_CURRENCIES.map(currency => ({ currency, unitAmount: 0 })) });
  await catalogue.setOfferStatus(sql, actor, offerId, 'active', false);
});
afterAll(async () => { await drop?.(); });

it('persists safe product artwork and rejects executable and protocol-relative URLs', async () => {
  const p = await catalogue.updateProduct(sql, actor, productId, { imageUrl: 'https://example.test/icon.png' });
  expect(p.image_url).toBe('https://example.test/icon.png');
  for (const imageUrl of ['javascript:alert(1)', '//example.test/icon.png', 'data:text/html,x']) {
    await expect(catalogue.updateProduct(sql, actor, productId, { imageUrl })).rejects.toThrow();
  }
  expect((await catalogue.updateProduct(sql, actor, productId, { imageUrl: '/assets/icon.png' })).image_url).toBe('/assets/icon.png');
});
it('renders a curated product link and server-rendered edition page with public metadata', async () => {
  const store = await (await client.request('/store')).text();
  expect(store).toContain('/store/products/curated');
  expect(store).not.toContain('name="businessName"');
  const detail = await (await client.request('/store/products/curated?sku=curated-community')).text();
  expect(detail).toContain('Community');
  expect(detail).toContain('name="sku"');
  expect(detail).toContain('name="robots" content="index,follow"');
  expect(detail).toMatch(/data-organisation[^>]*hidden=""[^>]*disabled=""/);
  expect(detail).toContain('https://stripe.com');
  expect(await (await client.request('/portal/login')).text()).toContain('content="noindex,nofollow"');
});
it('configures organisation details consistently in the catalogue and product form', async () => {
  await catalogue.updateOffer(sql, actor, offerId, { organisationDetails: 'required' });
  const items = await catalogue.listPublicCatalogue(sql, new Date());
  expect(items[0]?.needsOrganisation).toBe(true);
  const detail = await (await client.request('/store/products/curated')).text();
  expect(detail).toContain('name="country"');
  expect(detail).toContain('Australia');
  expect(detail).not.toContain('Country (two-letter code');
  const missing = await client.request('/checkout', { method: 'POST', form: { sku: 'curated-community', currency: 'aud', quantity: '1', email: 'required@example.test', name: 'Buyer', idempotencyKey: newId('req') } });
  expect(missing.status).toBe(422);
  expect(await missing.text()).toContain('Business name and country are required');
  await catalogue.updateOffer(sql, actor, offerId, { organisationDetails: 'auto' });
});
it('excludes private products and unavailable majors/policies from catalogue and sitemap', async () => {
  for (const change of ['private', 'major', 'policy']) {
    if (change === 'private') await catalogue.updateProduct(sql, actor, productId, { visibility: 'private' });
    if (change === 'major') await catalogue.updateMajor(sql, actor, majorId, { status: 'sales_closed' });
    if (change === 'policy') await sql`UPDATE product_edition_policies SET status = 'retired' WHERE id = ${policyId}`;
    expect(await catalogue.listPublicCatalogue(sql, new Date())).toEqual([]);
    expect((await client.request('/store/products/curated')).status).toBe(404);
    expect(await (await client.request('/sitemap.xml')).text()).not.toContain('/store/products/curated');
    await catalogue.updateProduct(sql, actor, productId, { visibility: 'public' });
    await catalogue.updateMajor(sql, actor, majorId, { status: 'active' });
    await sql`UPDATE product_edition_policies SET status = 'active' WHERE id = ${policyId}`;
  }
});

it('does not let personal-only configuration bypass organisation licence ownership', async () => {
  const p = await catalogue.getMajor(sql, majorId);
  const business = p.editions.find(e => e.edition_id === 'business')!;
  await expect(catalogue.createOffer(sql, actor, { sku: 'invalid-personal', name: 'Invalid personal', kind: 'single', billing: 'one_time', organisationDetails: 'none', components: [{ editionPolicyId: business.id, termType: 'perpetual', seatsPerUnit: 1 }] })).rejects.toThrow('Organisation-owned editions require');
});
it('shares with a preview image, and campaign parameters keep one address for search', async () => {
  for (const path of ['/', '/store', '/store/products/curated?utm_source=ad&gclid=1']) {
    const html = await (await client.request(path)).text();
    const image = /property="og:image" content="([^"]+)"/.exec(html)![1]!;
    expect(image).toMatch(/^https?:/);
    expect(/rel="canonical" href="([^"]+)"/.exec(html)![1]).not.toContain('utm_');
    if (!image.endsWith('/assets/social.png')) continue;
    const res = await client.request('/assets/social.png');
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await res.arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([80, 78, 71]));
  }
});

it('returns a crawlable sitemap and excludes private route groups in robots', async () => {
  const sitemap = await client.request('/sitemap.xml');
  expect(sitemap.headers.get('content-type')).toContain('application/xml');
  expect(await sitemap.text()).toContain('http://localhost:8787/store/products/curated');
  const robots = await (await client.request('/robots.txt')).text();
  expect(robots).toContain('Allow: /');
  expect(robots).toContain('Disallow: /portal');
  expect(robots).toContain('Sitemap: http://localhost:8787/sitemap.xml');
});

it('rejects organisation requirements on an individual-only offer', async () => {
  await expect(catalogue.createOffer(sql, actor, { sku: 'contradictory', name: 'Contradictory', kind: 'single', billing: 'free', customerKind: 'individual', organisationDetails: 'required', components: [{ editionPolicyId: policyId, termType: 'perpetual' }] })).rejects.toThrow('Individual-only offers cannot require');
});

it('puts every choice beside the summary, keeps it in the address and never offers a dead end', async () => {
  const html = await (await client.request('/store/products/curated?currency=eur')).text();
  expect(html.split('</header>')[0]).not.toContain('name="currency"');
  expect(html).toMatch(/<input type="radio" name="edition" value="community" checked/);
  expect(html).toContain('<option value="eur" selected="">EUR</option>');
  expect(html).toMatch(/<dt>Total<\/dt><dd data-out="total">Free<\/dd>/);
  expect(html).toContain('Get free licence');
  expect(html).toMatch(/app\.js\?v=[a-f0-9]+/);
  const stale = await (await client.request('/store/products/curated?sku=retired-sku&quantity=99')).text();
  expect(stale).toContain('no longer sold');
  expect(stale).toContain('name="quantity" value="1"');
  const gone = await client.request('/store/products/none');
  expect([gone.status, (await gone.text()).includes('Browse software')]).toEqual([404, true]);
});

it('welcomes a first visitor with what is on sale, and an owner with their licences', async () => {
  const home = await (await client.request('/')).text();
  for (const text of ['href="/store/products/curated?currency=aud"', 'Manage my licences', 'Browse software', 'content="index,follow"']) expect(home).toContain(text);
  await catalogue.updateProduct(sql, actor, productId, { visibility: 'private' });
  for (const path of ['/', '/store']) expect(await (await client.request(path)).text()).toMatch(/Nothing is on sale just yet.*Contact support/s);
  await catalogue.updateProduct(sql, actor, productId, { visibility: 'public' });
});

it('shows editions but takes no orders while the store is closed', async () => {
  const { env } = testConfig();
  const closed = new Client({ ...httpEnv(sqlUrl, env), STRIPE_SECRET_KEY: undefined });
  const html = await (await closed.request('/store/products/curated')).text();
  expect(html).toContain('Orders are not open yet');
  expect(html).toMatch(/<button class="buy-button"[^>]*disabled/);
});

it('takes a buyer back to exactly what they chose', async () => {
  const id = newId('chk');
  const [o] = await sql<{ price: string }[]>`SELECT id AS price FROM price_versions WHERE offer_id = ${offerId} AND currency = 'nzd'`;
  const add = (cid: string, status: string) => sql`INSERT INTO checkouts (id, idempotency_key, email, offer_id, price_version_id, quantity, currency, unit_amount, expected_subtotal, mode, snapshot, status, expires_at)
    VALUES (${cid}, ${cid}, 'a@b.example', ${offerId}, ${o!.price}, 1, 'nzd', 0, 0, 'payment', ${sql.json({ offer: { sku: 'curated-community', name: 'Community registration' }, price: { unitAmount: 0 } })}, ${status}, now())`;
  await add(id, 'open');
  const cancelled = await (await client.request(`/checkout/${id}/cancelled`)).text();
  expect(cancelled).toContain('Nothing was charged');
  expect(cancelled).toContain('href="/store/products/curated?sku=curated-community&amp;currency=nzd"');
  for (const [status, text] of [['completed', 'Your licence is ready'], ['expired', 'has expired'], ['failed', 'did not go through'], ['needs_review', 'do not pay again'], ['awaiting_payment', 'do not pay again'], ['open', 'Confirming your order']] as const) {
    await sql`UPDATE checkouts SET status = ${status} WHERE id = ${id}`;
    const page = await (await client.request(`/checkout/${id}/return`)).text();
    expect(page).toContain(text);
    expect(page).toContain(id);
    expect(page.includes('data-order="')).toBe(status === 'open'); // only then does the page keep checking
    if (status !== 'open') expect((await client.request(`/checkout/${id}/cancelled`)).status).toBe(303); // never "nothing was charged" once that may be untrue
  }
  expect((await client.request('/checkout/chk_none/return')).status).toBe(404);
});
it('shows the edition name set on the product, not the generic one', async () => {
  await sql`UPDATE product_edition_policies SET display_name = 'Community Plus' WHERE id = ${policyId}`;
  expect((await catalogue.listPublicCatalogue(sql, new Date()))[0]!.components[0]).toMatchObject({ edition: 'Community Plus', editionId: 'community' });
  const page = await (await client.request('/store/products/curated')).text();
  expect(page).toMatch(/data-edition-name="community"[^>]*>Community Plus</);
});
