// Partner rates per product: commission for referral and sales partners, discount for resellers.
// A partner's own rate wins over the usual one for its kind. No rate means no partner price.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { isUniqueViolation, type Db, type Sql } from '../db/client.ts';
import { AppError, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { KIND_TEXT, type PartnerKind } from './access.ts';
import { requireHighRisk, requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { listPublicCatalogue } from './catalogue.ts';
import { openPartnerWorkspace } from './workspaces.ts';

/** Agreed ranges, in 1/100 of a percent. The database enforces the same numbers. */
export const RATE_RANGE: Record<PartnerKind, readonly [number, number]> = { referral: [1000, 1500], sales: [2000, 3000], reseller: [2500, 4000] };
export const percent = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
/** What a reseller pays for one unit: the published price less its discount, to the nearest cent. */
export const wholesale = (unitAmount: number, discountBps: number) => Math.round((unitAmount * (10_000 - discountBps)) / 10_000);

export const RateInput = z.object({
  kind: z.enum(['referral', 'sales', 'reseller']), productId: z.string().min(1), partnerId: z.string().min(1).nullish().transform((v) => v || null),
  /** Percent, for example 12.5. null removes the rate. */
  percent: z.number().nullable(),
}).strict();

export async function setPartnerRate(sql: Sql, actor: Actor, raw: unknown): Promise<{ rateId: string | null }> {
  requireHighRisk(actor, 'partners:manage');
  const input = RateInput.parse(raw);
  const bps = input.percent === null ? null : Math.round(input.percent * 100);
  const [lo, hi] = RATE_RANGE[input.kind];
  if (bps !== null && (bps < lo || bps > hi || Math.abs(bps - input.percent! * 100) > 1e-6)) throw invalid(`The rate for ${KIND_TEXT[input.kind]}s must be between ${percent(lo)} and ${percent(hi)}, with at most two decimals`);
  return sql.begin(async (tx) => {
    const [product] = await tx<{ id: string; slug: string }[]>`SELECT id, slug FROM products WHERE id = ${input.productId} OR slug = ${input.productId}`;
    if (!product) throw notFound('Product');
    if (input.partnerId) {
      const [p] = await tx<{ kind: string }[]>`SELECT kind FROM partners WHERE customer_id = ${input.partnerId} FOR SHARE`;
      if (!p) throw notFound('Partner');
      if (p.kind !== input.kind) throw invalid(`This partner is of another kind, not ${KIND_TEXT[input.kind]}`);
    }
    const [old] = await tx<{ rate_bps: number }[]>`UPDATE partner_rates SET ended_at = now() WHERE kind = ${input.kind} AND product_id = ${product.id} AND partner_id IS NOT DISTINCT FROM ${input.partnerId} AND ended_at IS NULL RETURNING rate_bps`;
    const rateId = bps === null ? null : newId('prt');
    if (rateId) {
      try {
        await tx.savepoint((sp) => sp`INSERT INTO partner_rates (id, kind, product_id, partner_id, rate_bps, created_by) VALUES (${rateId}, ${input.kind}, ${product.id}, ${input.partnerId}, ${bps}, ${actor.label})`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError('conflict', 'Someone else just changed this rate. Reload and try again.');
        throw e;
      }
    }
    await audit(tx, actor, { action: 'partner.rate_set', resourceType: 'product', resourceId: product.id, detail: { kind: input.kind, partnerId: input.partnerId, fromBps: old?.rate_bps ?? null, toBps: bps } });
    return { rateId };
  });
}

/** Current rates, by product. For staff. */
export async function listRates(db: Db, actor: Actor, partnerId: string | null = null) {
  requirePermission(actor, 'partners:read');
  return [...await db<{ product_id: string; slug: string; product_name: string; kind: PartnerKind; rate_bps: number }[]>`
    SELECT r.product_id, p.slug, p.name AS product_name, r.kind, r.rate_bps FROM partner_rates r JOIN products p ON p.id = r.product_id
    WHERE r.ended_at IS NULL AND r.partner_id IS NOT DISTINCT FROM ${partnerId} ORDER BY p.name, r.kind`];
}

/** The rate for an offer: the lowest of its products, so a bundle never gives more than any part of it. Null when any product has none.
 * With `at`, the rate at that moment. */
export async function rateForOffer(db: Db, partner: { id: string; kind: PartnerKind }, offerId: string, at: Date | null = null): Promise<number | null> {
  const valid = at ? db`created_at <= ${at} AND (ended_at IS NULL OR ended_at > ${at})` : db`ended_at IS NULL`;
  const [r] = await db<{ rate: number | null }[]>`
    SELECT CASE WHEN bool_and(x.rate IS NOT NULL) THEN min(x.rate) END AS rate FROM (
      SELECT coalesce((SELECT rate_bps FROM partner_rates WHERE ${valid} AND kind = ${partner.kind} AND product_id = m.product_id AND partner_id = ${partner.id}),
                      (SELECT rate_bps FROM partner_rates WHERE ${valid} AND kind = ${partner.kind} AND product_id = m.product_id AND partner_id IS NULL)) AS rate
      FROM offer_entitlement_components c JOIN product_edition_policies ep ON ep.id = c.edition_policy_id JOIN product_majors m ON m.id = ep.product_major_id WHERE c.offer_id = ${offerId}) x`;
  return r?.rate ?? null;
}

/** Whether tax comes on top, as the agreement promises to show. */
export const taxText = (p: { tax_label: string | null; tax_rate_bps: number | null; tax_behavior: string; automatic_tax: boolean }) =>
  p.automatic_tax ? 'tax is worked out at payment' : p.tax_rate_bps && p.tax_label ? `plus ${p.tax_label} ${percent(p.tax_rate_bps)}` : p.tax_behavior === 'inclusive' ? 'tax included' : 'no tax added';

export interface PartnerPrice { offerId: string; sku: string; name: string; billing: string; unitAmount: number; rateBps: number; partnerAmount: number;
  /** Commission on a price that includes tax we do not know yet: the real amount is a little lower. */
  estimate: boolean; tax: string; minQuantity: number; maxQuantity: number }

/** What this partner can sell, with its own rate. Resellers: one-time licences only, at their price. Others: their commission. */
export async function partnerPrices(db: Db, config: Config, actor: Actor, partnerId: string): Promise<{ kind: PartnerKind; currency: string; prices: PartnerPrice[] }> {
  const ws = await openPartnerWorkspace(db, config, actor, partnerId);
  const [p] = await db<{ currency: string }[]>`SELECT currency FROM partners WHERE customer_id = ${partnerId}`;
  const offers = await db<{ id: string; sku: string; name: string; billing: string; unit_amount: number; tax_label: string | null; tax_rate_bps: number | null; tax_behavior: string; automatic_tax: boolean; min_quantity: number; max_quantity: number }[]>`
    SELECT o.id, o.sku, o.name, o.billing, v.unit_amount, v.tax_label, v.tax_rate_bps, v.tax_behavior, o.automatic_tax, o.min_quantity, o.max_quantity FROM offers o JOIN LATERAL (
      SELECT * FROM price_versions WHERE offer_id = o.id AND status = 'active' AND currency = ${p!.currency} AND (effective_from IS NULL OR effective_from <= now()) AND (effective_until IS NULL OR effective_until > now())
      ORDER BY created_at DESC LIMIT 1) v ON true -- the price checkout uses
    WHERE o.status = 'active' AND o.visibility = 'public' AND o.billing <> 'free' AND v.unit_amount > 0 AND (o.available_from IS NULL OR o.available_from <= now()) AND (o.available_until IS NULL OR o.available_until > now())
      ${ws.kind === 'reseller' ? db`AND o.billing = 'one_time' AND NOT o.automatic_tax` : db``} ORDER BY o.name`;
  // The store decides what is on sale, so partners are never quoted something nobody can buy.
  const onSale = new Set((await listPublicCatalogue(db, new Date())).map((o) => o.sku));
  const prices: PartnerPrice[] = [];
  for (const o of offers.filter((x) => onSale.has(x.sku))) {
    const rate = await rateForOffer(db, ws, o.id);
    if (rate === null) continue;
    const cut = o.unit_amount - wholesale(o.unit_amount, rate);
    prices.push({ offerId: o.id, sku: o.sku, name: o.name, billing: o.billing, unitAmount: o.unit_amount, rateBps: rate, partnerAmount: ws.kind === 'reseller' ? o.unit_amount - cut : cut,
      estimate: ws.kind !== 'reseller' && o.tax_behavior === 'inclusive' && !o.tax_rate_bps,
      tax: taxText(o), minQuantity: o.min_quantity, maxQuantity: o.max_quantity });
  }
  return { kind: ws.kind, currency: p!.currency, prices };
}
