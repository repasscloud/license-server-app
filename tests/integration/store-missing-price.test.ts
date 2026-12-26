import { expect, it } from 'vitest';
import { freshDatabase } from '../helpers/db.ts';
import { seedProduct, seedServerProduct, superActor, testConfig, makeOffer } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import * as catalogue from '../../src/services/catalogue.ts';
it('an offer that lost one currency leaves the store, and every page still opens', async () => {
  const { sql, drop, url } = await freshDatabase(), actor = superActor(), { config, env } = testConfig(), c = new Client(httpEnv(url, env));
  const a = await seedServerProduct(sql, config, actor), b = await seedProduct(sql, config, actor, 'second');
  const ids: string[] = [];
  for (const [sku, comp] of [['one', { editionPolicyId: a.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }], ['two', { editionPolicyId: b.editions.business, termType: 'perpetual', seatsPerUnit: 1 }]] as const) {
    const { id } = await makeOffer(sql, actor, sku, [comp], {}) as unknown as { id: string }; ids.push(id);
    await catalogue.createPriceSet(sql, actor, id, { prices: catalogue.STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: 10000 })) });
    await catalogue.setOfferStatus(sql, actor, id, 'active', false);
  }
  const skus = async () => (await catalogue.listPublicCatalogue(sql, new Date())).map((o) => o.sku).sort();
  expect(await skus()).toEqual(['one', 'two']);
  const [p] = await sql<{ id: string }[]>`SELECT id FROM price_versions WHERE offer_id = ${ids[0]!} AND currency = 'usd' AND status = 'active'`;
  await catalogue.archivePriceVersion(sql, actor, p!.id);
  expect(await skus()).toEqual(['two']);
  for (const cur of ['usd', 'aud']) for (const path of ['/', '/store', '/store/products/second']) expect([path, (await c.request(`${path}?currency=${cur}`)).status]).toEqual([path, 200]);
  await sql`ALTER TABLE price_versions DISABLE TRIGGER USER`;
  await sql`UPDATE price_versions SET effective_until = now() - interval '1 minute' WHERE offer_id = ${ids[1]!} AND currency = 'usd'`;
  expect(await skus()).toEqual([]);
  for (const path of ['/', '/store']) expect((await c.request(`${path}?currency=usd`)).status).toBe(200);
  await drop();
});
