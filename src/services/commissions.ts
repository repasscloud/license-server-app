// Commission for referral and sales partners. A code on the order ties a direct sale to its partner. A renewal is a sale of
// its own, for the partner that manages the licence at that time (entitlements.renewal_by). What a commission
// is worth is always read from the payment itself (partner_commission_values), never stored.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { isUniqueViolation, type Db, type Sql, type Tx } from '../db/client.ts';
import { conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { money } from '../lib/money.ts';
import { BILLING, requireMembership, requirePartnersEnabled, type PartnerKind } from './access.ts';
import { requireHighRisk, requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { rateForOffer } from './partner-rates.ts';

/** Commission counts this many days after payment. The partner agreements say the same. */
export const EARNED_AFTER_DAYS = 7;
export interface Referral { partnerId: string; rateBps: number }

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters and digits, so every byte maps evenly; no I, O, 0 or 1
const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => ALPHABET[b % 32]).join('');
export const cleanCode = (raw: string) => raw.trim().toUpperCase();

/** The partner behind a code, when it may earn commission now. */
export async function partnerByCode(db: Db, config: Config, raw: string): Promise<{ id: string; kind: PartnerKind; code: string } | null> {
  if (!config.partnersEnabled || !/^[A-Z2-9]{8}$/.test(cleanCode(raw))) return null;
  const [p] = await db<{ id: string; kind: PartnerKind; code: string }[]>`
    SELECT p.customer_id AS id, p.kind, p.code FROM partners p JOIN customers c ON c.id = p.customer_id AND c.status = 'active' WHERE p.code = ${cleanCode(raw)} AND p.status = 'approved' AND p.kind IN ('referral', 'sales')
      AND EXISTS (SELECT 1 FROM partner_agreement_acceptances x WHERE x.partner_id = p.customer_id AND x.agreement_id = current_partner_agreement(p.kind))`;
  return p ?? null;
}

/** Freeze the partner and its rate on an order. A wrong code stops the order, so the buyer can correct it before paying. */
export async function referralFor(db: Db, config: Config, actor: Actor, raw: string, order: { offerId: string; customerId: string; email: string }): Promise<Referral | null> {
  const p = await partnerByCode(db, config, raw);
  if (!p) throw invalid('We do not know this partner code. Check it, or leave it empty.');
  const own = order.customerId === p.id || (await db`SELECT 1 FROM customer_members m JOIN portal_users u ON u.id = m.portal_user_id WHERE m.customer_id = ${p.id} AND u.email = ${order.email}`).length > 0;
  if (own) {
    // Not said on the page: anyone can type an address there, and the answer would reveal who works for the partner.
    await audit(db, actor, { action: 'commission.own_purchase', resourceType: 'partner', resourceId: p.id, detail: { offerId: order.offerId } });
    return null;
  }
  const rateBps = await rateForOffer(db, p, order.offerId);
  return rateBps === null ? null : { partnerId: p.id, rateBps };
}

/** A purchase this long before or after a licence of the same product ends renews it. The partner agreements say the same. */
export const RENEWAL_DAYS = 90;

/** The partner that manages the renewal of what this customer is buying again. Null when there is nothing to renew, or its latest
 * licence renews with us. Licences bought in the other Stripe mode do not count: a rehearsal must not decide a real sale. */
export async function renewedFrom(tx: Tx, customerId: string, productIds: string[], livemode: boolean, now: Date): Promise<string | null> {
  const [e] = await tx<{ renewal_by: string | null }[]>`
    SELECT e.renewal_by FROM entitlements e JOIN product_majors m ON m.id = e.product_major_id
    LEFT JOIN purchase_lines pl ON pl.id = e.purchase_line_id LEFT JOIN purchases p ON p.id = pl.purchase_id LEFT JOIN checkouts k ON k.id = p.checkout_id LEFT JOIN partner_orders o ON o.purchase_id = p.id
    WHERE e.customer_id = ${customerId} AND coalesce(o.livemode, k.livemode, ${livemode}) = ${livemode} AND e.status = 'active' AND m.product_id IN (SELECT jsonb_array_elements_text(${tx.json(productIds)}::jsonb))
      AND e.expires_at BETWEEN ${new Date(now.getTime() - RENEWAL_DAYS * 86_400_000)} AND ${new Date(now.getTime() + RENEWAL_DAYS * 86_400_000)} ORDER BY e.expires_at DESC, e.created_at DESC, e.id LIMIT 1`;
  return e?.renewal_by ?? null;
}

/** Who managed the renewals of these licences at a moment in the past: the first later move says who had them before it. */
export async function renewalManagersAt(tx: Tx, entitlementIds: string[], at: Date): Promise<(string | null)[]> {
  const rows = await tx<{ manager: string | null }[]>`
    SELECT DISTINCT CASE WHEN h.id IS NULL THEN e.renewal_by ELSE h.from_partner END AS manager FROM entitlements e
    LEFT JOIN LATERAL (SELECT id, from_partner FROM licence_handovers WHERE entitlement_id = e.id AND duty = 'renewals' AND created_at > ${at} ORDER BY created_at, id LIMIT 1) h ON true
    WHERE e.id IN (SELECT jsonb_array_elements_text(${tx.json(entitlementIds)}::jsonb))`;
  return rows.map((r) => r.manager);
}

/** What a partner earns when a licence that it manages is renewed: its own rate, now or when a payment that we handle late was made.
 * Null, and in the audit history, when it may not earn. */
export async function renewalReferral(tx: Tx, actor: Actor, partnerId: string, customerId: string, offerId: string, at: Date | null = null): Promise<Referral | null> {
  const [p] = await tx<{ kind: PartnerKind; status: string; own: boolean }[]>`
    SELECT coalesce((SELECT a.detail->>'kindFrom' FROM audit_events a WHERE a.resource_type = 'partner' AND a.resource_id = p.customer_id AND a.occurred_at > ${at} AND a.action = 'partner.updated' ORDER BY a.occurred_at, a.id LIMIT 1), p.kind) AS kind,
      CASE WHEN c.status = 'active' THEN coalesce((SELECT a.detail->>'from' FROM audit_events a WHERE a.resource_type = 'partner' AND a.resource_id = p.customer_id AND a.occurred_at > ${at}
        AND a.action IN ('partner.approve', 'partner.reject', 'partner.suspend', 'partner.reinstate', 'partner.terminate') ORDER BY a.occurred_at, a.id LIMIT 1), p.status) ELSE c.status END AS status,
      p.customer_id = ${customerId} OR EXISTS (SELECT 1 FROM customer_members m JOIN portal_users u ON u.id = m.portal_user_id JOIN customers x ON x.id = ${customerId} WHERE m.customer_id = p.customer_id AND u.email = x.billing_email) AS own
    FROM partners p JOIN customers c ON c.id = p.customer_id WHERE p.customer_id = ${partnerId}`;
  // A reseller earns its margin on its own orders, not commission on what a customer pays us.
  if (p!.kind === 'reseller') return null;
  const rateBps = p!.status === 'approved' && !p!.own ? await rateForOffer(tx, { id: partnerId, kind: p!.kind }, offerId, at) : null;
  if (rateBps !== null) return { partnerId, rateBps };
  await audit(tx, actor, { action: 'commission.renewal_not_due', resourceType: 'partner', resourceId: partnerId, detail: { customerId, offerId, reason: p!.own ? 'own purchase' : p!.status !== 'approved' ? `partner ${p!.status}` : 'no rate' } });
  return null;
}

type Payment = { purchaseId: string } | { invoiceId: string };
/** Called once for each payment that a partner brought: a referred order, or a renewal of a licence it manages. */
export async function recordCommission(tx: Tx, actor: Actor, r: Referral, sale: Payment & { renewal?: boolean; livemode: boolean; currency: string; total: number; tax: number }, now: Date): Promise<void> {
  const basis = Math.max(0, sale.total - sale.tax);
  if (!basis) return;
  const purchaseId = 'purchaseId' in sale ? sale.purchaseId : null, invoiceId = 'invoiceId' in sale ? sale.invoiceId : null;
  const id = newId('pcm'), amount = Math.round((basis * r.rateBps) / 10_000);
  await tx`INSERT INTO partner_commissions (id, partner_id, purchase_id, invoice_id, renewal, livemode, currency, basis, rate_bps, amount, earned_at, created_at)
    VALUES (${id}, ${r.partnerId}, ${purchaseId}, ${invoiceId}, ${!!sale.renewal}, ${sale.livemode}, ${sale.currency}, ${basis}, ${r.rateBps}, ${amount}, ${new Date(now.getTime() + EARNED_AFTER_DAYS * 86_400_000)}, ${now})`;
  await audit(tx, actor, { action: 'commission.recorded', resourceType: 'partner', resourceId: r.partnerId, detail: { commissionId: id, ...(purchaseId ? { purchaseId } : { invoiceId }), renewal: !!sale.renewal, basis, rateBps: r.rateBps, amount, currency: sale.currency } });
}

export interface CommissionTotals { currency: string; waiting: number; earned: number; paid: number; /** Negative when a paid sale was refunded later. */ owed: number }
async function totals(db: Db, partnerId: string, livemode: boolean, now: Date): Promise<CommissionTotals[]> {
  const rows = await db<Omit<CommissionTotals, 'owed'>[]>`
    SELECT currency, sum(waiting)::bigint AS waiting, sum(earned)::bigint AS earned, sum(paid)::bigint AS paid FROM (
      SELECT currency, CASE WHEN earned_at > ${now} THEN amount ELSE 0 END AS waiting, CASE WHEN earned_at <= ${now} THEN amount ELSE 0 END AS earned, 0 AS paid FROM partner_commission_values WHERE partner_id = ${partnerId} AND livemode = ${livemode}
      UNION ALL SELECT currency, 0, 0, amount FROM commission_payments WHERE partner_id = ${partnerId} AND livemode = ${livemode}) x GROUP BY currency ORDER BY currency`;
  return rows.map((r) => ({ ...r, owed: r.earned - r.paid }));
}

export interface CommissionSale { id: string; product: string; currency: string; amount: number; rate_bps: number; renewal: boolean; state: 'waiting' | 'earned' | 'cancelled'; earned_at: Date; created_at: Date }
export interface CommissionPayment { id: string; currency: string; amount: number; reference: string; created_at: Date; corrected: boolean; correction: boolean }
async function details(db: Db, partnerId: string, livemode: boolean, now: Date): Promise<{ totals: CommissionTotals[]; sales: CommissionSale[]; payments: CommissionPayment[] }> {
  const sales = await db<CommissionSale[]>`
    SELECT v.id, coalesce(pl.snapshot, k.snapshot)->'offer'->>'name' AS product, v.currency, v.amount, v.rate_bps, v.renewal, v.earned_at, v.created_at,
      CASE WHEN v.payment_status IN ('refunded', 'disputed') THEN 'cancelled' WHEN v.earned_at > ${now} THEN 'waiting' ELSE 'earned' END AS state
    FROM partner_commission_values v LEFT JOIN purchase_lines pl ON pl.purchase_id = v.purchase_id AND pl.position = 0
      LEFT JOIN invoices i ON i.id = v.invoice_id LEFT JOIN subscriptions s ON s.id = i.subscription_id LEFT JOIN checkouts k ON k.id = s.checkout_id WHERE v.partner_id = ${partnerId} AND v.livemode = ${livemode} ORDER BY v.created_at DESC, v.id DESC LIMIT 200`;
  const payments = await db<CommissionPayment[]>`
    SELECT y.id, y.currency, y.amount, y.reference, y.created_at, EXISTS (SELECT 1 FROM commission_payments x WHERE x.corrects = y.id) AS corrected, y.corrects IS NOT NULL AS correction
    FROM commission_payments y WHERE y.partner_id = ${partnerId} AND y.livemode = ${livemode} ORDER BY y.created_at DESC, y.id DESC LIMIT 200`;
  return { totals: await totals(db, partnerId, livemode, now), sales: [...sales], payments: [...payments] };
}

/** For the partner, even after it left: earned commission stays payable. It never says who bought. */
export async function commissionSummary(sql: Sql, config: Config, actor: Actor, partnerId: string, livemode: boolean, now = new Date()) {
  requirePartnersEnabled(config);
  await requireMembership(sql, actor, partnerId, BILLING);
  const [p] = await sql<{ kind: PartnerKind; status: string; code: string | null }[]>`SELECT kind, status, code FROM partners WHERE customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  let code = p.kind === 'reseller' || p.status !== 'approved' ? null : p.code;
  // Made on first use. A clash is so unlikely that a few tries are plenty.
  for (let i = 0; !code && i < 5 && p.kind !== 'reseller' && p.status === 'approved'; i++) {
    try {
      code = await sql.begin(async (tx) => {
        const [made] = await tx<{ code: string }[]>`UPDATE partners SET code = ${newCode()} WHERE customer_id = ${partnerId} AND code IS NULL RETURNING code`;
        if (made) await audit(tx, actor, { action: 'partner.code_created', resourceType: 'partner', resourceId: partnerId });
        return made?.code ?? (await tx<{ code: string }[]>`SELECT code FROM partners WHERE customer_id = ${partnerId}`)[0]!.code;
      });
    } catch (e) { if (!isUniqueViolation(e)) throw e; }
  }
  return { code, link: code ? new URL(`/r/${code}`, config.publicBaseUrl).href : null, ...await details(sql, partnerId, livemode, now) };
}

export async function staffCommissions(db: Db, actor: Actor, partnerId: string, livemode: boolean, now = new Date()) {
  requirePermission(actor, 'partners:read');
  return details(db, partnerId, livemode, now);
}

export const CommissionPaymentInput = z.object({ amount: z.number().int().min(1), currency: z.string().regex(/^[a-z]{3}$/), reference: z.string().trim().min(1, 'Enter the bank reference').max(200) }).strict();

/** Staff send the money first. This records it, without the GST that a registered partner adds. */
export async function payCommission(sql: Sql, actor: Actor, partnerId: string, raw: unknown, livemode: boolean, now = new Date()): Promise<{ paymentId: string; owed: number }> {
  requireHighRisk(actor, 'partners:manage');
  const input = CommissionPaymentInput.parse(raw);
  return sql.begin(async (tx) => {
    if (!(await tx`SELECT 1 FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`).length) throw notFound('Partner');
    const same = await tx`SELECT 1 FROM commission_payments y WHERE y.partner_id = ${partnerId} AND y.livemode = ${livemode} AND y.corrects IS NULL AND lower(y.reference) = lower(${input.reference}) AND NOT EXISTS (SELECT 1 FROM commission_payments x WHERE x.corrects = y.id)`;
    if (same.length) throw conflict('A payment with this reference is already recorded for this partner');
    const owed = (await totals(tx, partnerId, livemode, now)).find((t) => t.currency === input.currency)?.owed ?? 0;
    if (owed <= 0) throw conflict('Nothing is owed to this partner in this currency yet');
    if (input.amount > owed) throw invalid(`Only ${money(owed, input.currency)} is owed to this partner`);
    const paymentId = newId('pcp');
    await tx`INSERT INTO commission_payments (id, partner_id, livemode, currency, amount, reference, created_by) VALUES (${paymentId}, ${partnerId}, ${livemode}, ${input.currency}, ${input.amount}, ${input.reference}, ${actor.label})`;
    await audit(tx, actor, { action: 'commission.paid', resourceType: 'partner', resourceId: partnerId, detail: { paymentId, amount: input.amount, currency: input.currency } });
    return { paymentId, owed: owed - input.amount };
  });
}

/** Take back a payment that was recorded by mistake. */
export async function correctCommissionPayment(sql: Sql, actor: Actor, paymentId: string, reason: string): Promise<{ partnerId: string }> {
  requireHighRisk(actor, 'partners:manage');
  const why = z.string().trim().min(3, 'Say why').max(200).parse(reason);
  return sql.begin(async (tx) => {
    const [y] = await tx<{ partner_id: string; livemode: boolean; currency: string; amount: number }[]>`SELECT partner_id, livemode, currency, amount FROM commission_payments WHERE id = ${paymentId} AND corrects IS NULL`;
    if (!y) throw notFound('Payment');
    await tx`SELECT 1 FROM partners WHERE customer_id = ${y.partner_id} FOR UPDATE`;
    if ((await tx`SELECT 1 FROM commission_payments WHERE corrects = ${paymentId}`).length) throw conflict('This payment was already taken back');
    await tx`INSERT INTO commission_payments (id, partner_id, livemode, currency, amount, reference, corrects, created_by) VALUES (${newId('pcp')}, ${y.partner_id}, ${y.livemode}, ${y.currency}, ${-y.amount}, ${why}, ${paymentId}, ${actor.label})`;
    await audit(tx, actor, { action: 'commission.payment_corrected', resourceType: 'partner', resourceId: y.partner_id, detail: { paymentId, amount: y.amount, reason: why } });
    return { partnerId: y.partner_id };
  });
}
