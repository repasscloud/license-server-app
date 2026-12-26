/** @jsxImportSource hono/jsx */
import { getCookie, setCookie } from 'hono/cookie';
import { partnerByCode } from '../services/commissions.ts';
import { Hono } from 'hono';
import { listPublicCatalogue, STORE_CURRENCIES } from '../services/catalogue.ts';
import { Catalogue, Home, ProductDetail, Problem, storeEntries, type StoreEntry } from '../views/storefront.tsx';
import { clampQuantity, selectStoreOffer } from '../views/store-offer.ts';
import { Layout } from '../views/layout.tsx';
import { loadSession } from './session.ts';
import type { AppEnv, Ctx } from './context.ts';

const COUNTRY_CURRENCY: Record<string, string> = {
  AU: 'aud', US: 'usd', GB: 'gbp', CA: 'cad', NZ: 'nzd', SG: 'sgd', HK: 'hkd', JP: 'jpy', CN: 'cny', CH: 'chf', LI: 'chf',
  AT: 'eur', BE: 'eur', CY: 'eur', DE: 'eur', EE: 'eur', ES: 'eur', FI: 'eur', FR: 'eur', GR: 'eur', HR: 'eur', IE: 'eur', IT: 'eur',
  LT: 'eur', LU: 'eur', LV: 'eur', MT: 'eur', NL: 'eur', PT: 'eur', SI: 'eur', SK: 'eur',
};
const geoCountry = (c: Ctx) => String((c.req.raw as { cf?: { country?: string } }).cf?.country ?? '');
const currencyFor = (c: Ctx) => {
  const asked = (c.req.query('currency') ?? '').toLowerCase();
  return STORE_CURRENCIES.includes(asked as typeof STORE_CURRENCIES[number]) ? asked : COUNTRY_CURRENCY[geoCountry(c)] ?? 'aud';
};
const canonical = (c: Ctx, path: string) => new URL(path, c.get('deps').config.publicBaseUrl).href;
const catalogue = async (c: Ctx) => storeEntries(await listPublicCatalogue(c.get('deps').sql, new Date()));
/** Selling needs a working Stripe key, and a production server still in test mode sells only to its testers. */
const isOpen = (c: Ctx, email: string | null) => { const { config } = c.get('deps'); return config.has('STRIPE_SECRET_KEY') && config.purchasesOpenTo(email ?? ''); };
const signedInEmail = async (c: Ctx) => {
  const session = await loadSession(c, 'customer');
  return session ? (await c.get('deps').sql<{ email: string }[]>`SELECT email FROM portal_users WHERE id = ${session.subjectId} AND status = 'active'`)[0]?.email ?? null : null;
};
/** Where a buyer picks up again: the same product with the same choices, or the store if it is no longer sold. */
export async function selectionUrl(c: Ctx, order: { sku?: string; currency?: string; quantity?: number }): Promise<string> {
  const entry = (await catalogue(c)).find((e: StoreEntry) => e.offers.some((o) => o.sku === order.sku));
  if (!entry) return '/store';
  const q = new URLSearchParams({ sku: order.sku!, ...(order.currency ? { currency: order.currency } : {}), ...(order.quantity && order.quantity > 1 ? { quantity: String(order.quantity) } : {}) });
  return `${entry.href}?${q}`;
}

export const storefront = new Hono<AppEnv>();
storefront.get('/', async c => c.html(<Layout title="Software and licences" realm="public" indexable description="Buy RePass Cloud software, and download or manage the licences you own." canonical={canonical(c, '/')}>
  <Home entries={await catalogue(c)} currency={currencyFor(c)} />
</Layout>));
storefront.get('/store', async c => c.html(<Layout title="Software" realm="public" indexable description="Compare RePass Cloud software editions and prices, and buy a licence." canonical={canonical(c, '/store')}>
  <Catalogue entries={await catalogue(c)} currency={currencyFor(c)} currencies={[...STORE_CURRENCIES]} open={isOpen(c, await signedInEmail(c))} />
</Layout>));
/** A partner's link. The code is only filled in on the order form, where the buyer sees it and can remove it. */
const refCookie = (c: Ctx) => `${c.get('deps').config.secureCookies ? '__Host-' : ''}rp_ref`;
storefront.get('/r/:code', async (c, next) => {
  const { sql, config } = c.get('deps');
  if (!config.partnersEnabled) return next();
  const p = await partnerByCode(sql, config, c.req.param('code'));
  if (p) setCookie(c, refCookie(c), p.code, { httpOnly: true, secure: config.secureCookies, sameSite: 'Lax', path: '/', maxAge: 30 * 86_400 });
  c.header('Cache-Control', 'no-store');
  return c.redirect('/store', 303);
});
const partnerCode = async (c: Ctx): Promise<string | null> => {
  const { sql, config } = c.get('deps'), raw = getCookie(c, refCookie(c));
  if (!config.partnersEnabled) return null;
  return raw ? (await partnerByCode(sql, config, raw))?.code ?? '' : '';
};
const product = async (c: Ctx) => {
  const path = new URL(c.req.url).pathname;
  const entry = (await catalogue(c)).find(e => e.href === path);
  if (!entry) return c.html(<Layout title="Not available" realm="public"><Problem title="This software is not available" text="It may have been renamed or is no longer sold. Licences you already own are not affected." again="/store" /></Layout>, 404);
  const sku = c.req.query('sku');
  const selected = selectStoreOffer(entry.offers, { sku, version: c.req.query('version'), edition: c.req.query('edition') });
  const email = await signedInEmail(c);
  return c.html(<Layout title={entry.name} realm="public" indexable description={entry.description || selected.description} canonical={canonical(c, entry.href)} image={entry.imageUrl ? new URL(entry.imageUrl, c.get('deps').config.publicBaseUrl).href : undefined}>
    <ProductDetail entry={entry} selected={selected} quantity={clampQuantity({ min: selected.minQuantity, max: selected.maxQuantity }, c.req.query('quantity'))} currency={currencyFor(c)} currencies={[...STORE_CURRENCIES]}
      csrf={c.get('csrf')} email={email} partnerCode={await partnerCode(c)} country={geoCountry(c)} open={isOpen(c, email)} missing={!!sku && !entry.offers.some((o) => o.sku === sku)} />
  </Layout>);
};
storefront.get('/store/products/:slug', product);
storefront.get('/store/bundles/:sku', product);
storefront.get('/sitemap.xml', async c => {
  const entries = await catalogue(c);
  const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const paths = ['/', '/store', ...entries.map(e => e.href)];
  return c.body(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map(p => `<url><loc>${escape(canonical(c, p))}</loc></url>`).join('')}</urlset>`, 200, { 'Content-Type': 'application/xml; charset=utf-8' });
});
