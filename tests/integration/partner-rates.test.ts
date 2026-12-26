// Partner rates (#117): agreed ranges, who may see them, and what they come to.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import type { Actor } from '../../src/services/actor.ts';
import { activatePriceVersion, createPriceSet, createPriceVersion, setOfferStatus, STORE_CURRENCIES, updateMajor, updateProduct } from '../../src/services/catalogue.ts';
import { partnerPrices, rateForOffer, RATE_RANGE, setPartnerRate, wholesale } from '../../src/services/partner-rates.ts';
import * as partners from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { seedProduct, seedServerProduct, superActor, testConfig, type SeededProduct } from '../helpers/fixtures.ts';
import { bootstrapAdminToken, Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, person, pricedOffer, signIn } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, config: Config, env: Env;
let cu: SeededProduct, cd: SeededProduct, kim: Actor, kimIt: string, bundle: string, server: string;
const admin = superActor();
const set = (kind: string, productId: string, percent: number | null, partnerId?: string) => setPartnerRate(sql, admin, { kind, productId, percent, partnerId });

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  cu = await seedServerProduct(sql, config, admin); cd = await seedProduct(sql, config, admin);
  const business = { editionPolicyId: cu.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }, desktop = { editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 1 };
  server = await pricedOffer(sql, admin, 'server', [business], 249901);
  bundle = await pricedOffer(sql, admin, 'bundle', [business, desktop], 300000);
  await pricedOffer(sql, admin, 'yearly', [{ editionPolicyId: cd.editions.business, termType: 'subscription', seatsPerUnit: 1 }], 50000, { billing: 'recurring' });
  await pricedOffer(sql, admin, 'secret', [business], 1000, { visibility: 'private' });
  kim = await person(sql, 'kim@kim.example');
  kimIt = await approvedPartner(sql, 'Kim IT', kim);
});
afterAll(() => drop());

describe('ranges', () => {
  it.each([['referral', 10, 15], ['sales', 20, 30], ['reseller', 25, 40]] as const)('%s: %d%% to %d%%, in the code and in the database', async (kind, lo, hi) => {
    expect(RATE_RANGE[kind]).toEqual([lo * 100, hi * 100]);
    for (const bad of [lo - 0.01, hi + 0.01, lo + 0.001, -5, 0]) await expect(set(kind, cd.productId, bad)).rejects.toThrow(/must be between/);
    for (const good of [lo, hi, lo + 0.29]) expect((await set(kind, cd.productId, good)).rateId).toMatch(/^prt_/);
    for (const bps of [lo * 100 - 1, hi * 100 + 1]) await expect(sql`INSERT INTO partner_rates (id, kind, product_id, rate_bps, created_by) VALUES (${`prt_${kind}${bps}`}, ${kind}, ${cu.productId}, ${bps}, 'x')`).rejects.toThrow(/partner_rates_range/);
    await set(kind, cd.productId, null);
  });
  it('a used rate never changes, and only one is current, even when two people save at once', async () => {
    await set('sales', cd.productId, 20);
    await expect(sql`UPDATE partner_rates SET rate_bps = 2500 WHERE ended_at IS NULL`).rejects.toThrow();
    const both = await Promise.allSettled([set('sales', cd.productId, 21), set('sales', cd.productId, 22)]);
    expect(both.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await sql`SELECT 1 FROM partner_rates WHERE kind = 'sales' AND product_id = ${cd.productId} AND ended_at IS NULL`).toHaveLength(1);
  });
});

describe('what a reseller pays', () => {
  it('is rounded to the nearest cent', () => {
    expect(wholesale(249901, 3000)).toBe(174931); // 174930.7
    expect(wholesale(1, 2500)).toBe(1);
    expect(wholesale(99999999999, 4000)).toBe(59999999999);
  });
  it('uses its own rate before the usual one, and the lowest rate in a bundle', async () => {
    const me = { id: kimIt, kind: 'reseller' as const };
    expect((await partnerPrices(sql, config, kim, kimIt)).prices).toEqual([]);
    await set('reseller', cu.productId, 30);
    expect(await rateForOffer(sql, me, server)).toBe(3000);
    expect(await rateForOffer(sql, me, bundle)).toBeNull(); // the other product has none
    await set('reseller', cd.productId, 25);
    expect(await rateForOffer(sql, me, bundle)).toBe(2500);
    await set('reseller', cu.productId, 40, kimIt);
    // Perpetual and fixed-term public offers only.
    expect((await partnerPrices(sql, config, kim, kimIt)).prices.map((p) => [p.sku, p.rateBps, p.partnerAmount])).toEqual([['bundle', 2500, 225000], ['server', 4000, 149941]]);
    await set('reseller', cu.productId, null, kimIt);
    expect(await rateForOffer(sql, me, server)).toBe(3000);
    await expect(set('sales', cu.productId, 25, kimIt)).rejects.toThrow(/another kind, not Authorised Sales Partner/);
  });
  it('lists only what can be bought now, and says when tax is worked out later', async () => {
    const skus = async () => (await partnerPrices(sql, config, kim, kimIt)).prices.map((p) => p.sku);
    const auto = await pricedOffer(sql, admin, 'auto', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 1 }], 10000, { automaticTax: true }, null);
    expect(await sql`SELECT 1 FROM offers WHERE id = ${auto} AND automatic_tax`).toHaveLength(1);
    // A reseller pays an amount we state beforehand, so it cannot order this one.
    const sales = await approvedPartner(sql, 'Sales Tax Co', kim, 'sales');
    for (const p of [cu, cd]) await set('sales', p.productId, 20);
    expect((await partnerPrices(sql, config, kim, sales)).prices.find((p) => p.sku === 'auto')!.tax).toBe('tax is worked out at payment');
    await updateMajor(sql, admin, cd.majorId, { status: 'sales_closed' });
    expect(await skus()).toEqual(['server']);
    await updateMajor(sql, admin, cd.majorId, { status: 'active' });
    await updateProduct(sql, admin, cd.productId, { status: 'retired' });
    expect(await skus()).toEqual(['server']);
    await updateProduct(sql, admin, cd.productId, { status: 'active' });
    expect(await skus()).toEqual(['bundle', 'server']);
    await setOfferStatus(sql, admin, auto, 'archived', false);
  });
  it('quotes the price the store sells at, once, and commission on it without included tax', async () => {
    const id = await approvedPartner(sql, 'Quote Co', kim, 'referral');
    for (const p of [cu, cd]) await set('referral', p.productId, 10);
    // Moving from yearly to monthly billing leaves the yearly price active. Only the newest is sold.
    const yearly = (await sql<{ id: string }[]>`SELECT id FROM offers WHERE sku = 'yearly'`)[0]!.id;
    await createPriceSet(sql, admin, yearly, { recurringInterval: 'month', prices: STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: 900 })) });
    const incl = await pricedOffer(sql, admin, 'incl', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 1 }], 11000, {}, null);
    const withTax = await createPriceVersion(sql, admin, { offerId: incl, currency: 'aud', unitAmount: 11000, taxBehavior: 'inclusive' });
    await activatePriceVersion(sql, admin, withTax.id as string);
    const { prices } = await partnerPrices(sql, config, kim, id);
    expect(prices.filter((p) => p.sku === 'yearly').map((p) => [p.unitAmount, p.partnerAmount, p.estimate])).toEqual([[900, 90, false]]);
    expect(prices.find((p) => p.sku === 'incl')).toMatchObject({ partnerAmount: 1100, estimate: true });
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    expect(await (await c.request(`/portal/partner/${id}/prices`)).text()).toMatch(/up to 11\.00 AUD[\s\S]*worked out without tax/);
    await setOfferStatus(sql, admin, incl, 'archived', false);
    for (const p of [cu, cd]) await set('referral', p.productId, null);
  });
  it('commission partners see what they earn instead', async () => {
    const id = await approvedPartner(sql, 'Refer Co', kim, 'referral');
    await set('referral', cu.productId, 12.5); await set('referral', cd.productId, 10);
    const r = await partnerPrices(sql, config, kim, id);
    expect(r.prices.map((p) => [p.sku, p.partnerAmount])).toEqual([['bundle', 30000], ['server', 31238], ['yearly', 90]]);
  });
});

describe('who sees prices', () => {
  it('not applicants, suspended partners, outsiders, or anyone without a code', async () => {
    const other = await person(sql, 'other@else.example');
    await expect(partnerPrices(sql, config, other, kimIt)).rejects.toThrow(/not found/i);
    await expect(partnerPrices(sql, config, { ...kim, mfaAt: null }, kimIt)).rejects.toThrow(/code/);
    const { partnerId } = await partners.applyAsPartner(sql, config, other, { create: { name: 'New Co', country: 'AU' } }, { kind: 'reseller', supportEmail: 'a@else.example', about: 'We would like to join.' });
    await expect(partnerPrices(sql, config, other, partnerId)).rejects.toThrow(/not active/);
    const { c } = await signIn(env, sql, config, other.label, { mfa: true });
    expect(await (await c.request(`/portal/partner/${partnerId}/prices`)).text()).not.toMatch(/\$|%/);
    await partners.decidePartner(sql, config, admin, kimIt, { decision: 'suspend', reason: 'Testing' });
    await expect(partnerPrices(sql, config, kim, kimIt)).rejects.toThrow(/not active/);
    await partners.decidePartner(sql, config, admin, kimIt, { decision: 'reinstate', reason: 'Testing' });
    const mine = await signIn(env, sql, config, kim.label, { mfa: true });
    const html = await (await mine.c.request(`/portal/partner/${kimIt}/prices`)).text();
    expect(html).toMatch(/server[\s\S]*2,499\.01[\s\S]*30%[\s\S]*1,749\.31/);
    expect(html).toMatch(/plus GST 10%/);
  });
  it('staff set them through the API with the right permission', async () => {
    const api = new Client(env);
    const { token } = await bootstrapAdminToken(sql, config, ['partners:read', 'partners:manage']);
    const put = (tok: string, percent: number, key: string) => api.request('/api/admin/v1/partner-rates', { method: 'PUT', token: tok, json: { kind: 'sales', productId: 'custodia', percent }, headers: { 'idempotency-key': key } });
    expect((await put(token, 25, 'rate-key-one')).status).toBe(200);
    expect((await put(token, 31, 'rate-key-two')).status).toBe(422);
    const { data } = await (await api.request('/api/admin/v1/partner-rates', { token })).json() as { data: { slug: string; kind: string; rate_bps: number }[] };
    expect(data).toContainEqual(expect.objectContaining({ slug: 'custodia', kind: 'sales', rate_bps: 2500 }));
    const { token: weak } = await bootstrapAdminToken(sql, config, ['partners:read']);
    expect((await put(weak, 25, 'rate-key-three')).status).toBe(403);
  });
});
