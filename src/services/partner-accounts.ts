// What resellers owe on invoices: their payment terms, the payments staff record, and the summary both sides see.

import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db, Sql } from '../db/client.ts';
import { conflict, invalid, notFound } from '../lib/errors.ts';
import { money } from '../lib/money.ts';
import { BILLING, requireMembership, requirePartnersEnabled } from './access.ts';
import { requireHighRisk, requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { invoiceNumber } from './invoices.ts';
import { addEntry, cancelInvoiced, creditBalance, issueLicences, lockInvoiced, owing, stillWorksTogether, tellDelivered } from './partner-orders.ts';
import { waitingReturns } from './partner-returns.ts';

export const TermsInput = z.object({
  /** 0 pays with each order. */
  termsDays: z.number().int().min(0).max(365),
  /** In minor units of the partner's currency. Set, it is an account: licences are issued before payment, up to this much owed. */
  creditLimit: z.number().int().min(1).max(99_999_999_999).nullable(),
}).strict();

/** Applies to new orders. An invoice already sent keeps its due date. */
export async function setTerms(sql: Sql, actor: Actor, partnerId: string, raw: unknown): Promise<z.infer<typeof TermsInput> & { partnerId: string }> {
  requireHighRisk(actor, 'partners:manage');
  const input = TermsInput.parse(raw);
  if (input.creditLimit !== null && input.termsDays === 0) throw invalid('An account needs payment terms of at least 1 day');
  return sql.begin(async (tx) => {
    const [p] = await tx<{ kind: string; terms_days: number; credit_limit: number | null }[]>`SELECT kind, terms_days, credit_limit FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    if (!p) throw notFound('Partner');
    if (p.kind !== 'reseller') throw invalid('Only resellers are invoiced');
    await tx`UPDATE partners SET terms_days = ${input.termsDays}, credit_limit = ${input.creditLimit} WHERE customer_id = ${partnerId}`;
    await audit(tx, actor, { action: 'partner.terms_set', resourceType: 'partner', resourceId: partnerId, detail: { from: { termsDays: p.terms_days, creditLimit: p.credit_limit }, to: input } });
    return { partnerId, ...input };
  });
}

export const PaymentInput = z.object({ amount: z.number().int().min(1), reference: z.string().trim().min(1, 'Enter the bank reference').max(200) }).strict();

/** Staff record money that arrived for one invoice. Paying the last of it releases a licence that was waiting. */
export async function recordPayment(sql: Sql, config: Config, actor: Actor, orderId: string, raw: unknown, now = new Date()): Promise<{ entryId: string; owed: number; delivered: boolean }> {
  requireHighRisk(actor, 'partners:manage');
  const input = PaymentInput.parse(raw);
  return sql.begin(async (tx) => {
    const o = await lockInvoiced(tx, orderId);
    if (o.owed <= 0) throw conflict('Nothing is owed on this order');
    if (input.amount > o.owed) throw invalid(`Only ${money(o.owed, o.currency)} is still owed on this order`);
    const same = await tx`SELECT 1 FROM partner_entries e WHERE e.order_id = ${orderId} AND e.kind = 'payment' AND lower(e.reference) = lower(${input.reference}) AND NOT EXISTS (SELECT 1 FROM partner_entries x WHERE x.corrects = e.id)`;
    if (same.length) throw conflict('A payment with this reference is already recorded for this order');
    const release = o.status === 'awaiting_payment' && input.amount === o.owed;
    if (release && !(await stillWorksTogether(tx, o))) throw conflict('The customer no longer works with this partner, so no licence can be issued. Return the payment, then cancel the order.');
    const entryId = await addEntry(tx, actor, o, { kind: 'payment', amount: input.amount, reference: input.reference });
    await audit(tx, actor, { action: 'partner.payment_recorded', resourceType: 'partner_order', resourceId: orderId, detail: { partnerId: o.partner_id, entryId, amount: input.amount, currency: o.currency } });
    if (release) {
      const { licenceIds } = await issueLicences(tx, config, actor, o, { source: 'partner_terms' }, now);
      const [inv] = await tx<{ number: number }[]>`SELECT number FROM customer_invoices WHERE partner_order_id = ${orderId}`;
      await tellDelivered(tx, config, o, licenceIds, null, `Invoice ${invoiceNumber(config, inv!.number, o.livemode)} is paid. Thank you.`);
    }
    return { entryId, owed: o.owed - input.amount, delivered: release };
  });
}

/** Take back a payment that was recorded by mistake. A licence it released stays: revoke that separately if needed. */
export async function correctPayment(sql: Sql, actor: Actor, entryId: string, reason: string): Promise<{ owed: number }> {
  requireHighRisk(actor, 'partners:manage');
  const why = z.string().trim().min(3, 'Say why').max(200).parse(reason);
  return sql.begin(async (tx) => {
    const [e] = await tx<{ order_id: string | null; amount: number; partner_id: string; currency: string; livemode: boolean }[]>`SELECT order_id, amount, partner_id, currency, livemode FROM partner_entries WHERE id = ${entryId} AND kind IN ('payment', 'credit_paid')`;
    if (!e) throw notFound('Payment');
    const [k] = await tx<{ kind: string }[]>`SELECT kind FROM partners WHERE customer_id = ${e.partner_id} FOR UPDATE`;
    if (k!.kind !== 'reseller') throw conflict('This partner is not a reseller any more. Make it one again first, because taking this back changes its account.');
    if (!e.order_id) {
      // Credit that never reached their bank is theirs to spend again.
      if ((await tx`SELECT 1 FROM partner_entries WHERE corrects = ${entryId}`).length) throw conflict('This payment was already taken back');
      await addEntry(tx, actor, { id: null, partner_id: e.partner_id, currency: e.currency, livemode: e.livemode }, { kind: 'credit_unpaid', amount: e.amount, reference: why, corrects: entryId });
      await audit(tx, actor, { action: 'partner.credit_payout_corrected', resourceType: 'partner', resourceId: e.partner_id, detail: { entryId, amount: e.amount, currency: e.currency, reason: why } });
      return { owed: 0 };
    }
    if ((await tx`SELECT 1 FROM partner_orders WHERE id = ${e.order_id} AND payment = 'card'`).length) throw conflict('This money completed an order paid by card, and its licence is already out. Settle it with the partner, and revoke the licence if needed.');
    const o = await lockInvoiced(tx, e.order_id);
    if ((await tx`SELECT 1 FROM partner_entries WHERE corrects = ${entryId}`).length) throw conflict('This payment was already taken back');
    const [p] = await tx<{ currency: string }[]>`SELECT currency FROM partners WHERE customer_id = ${o.partner_id}`;
    if (p!.currency !== o.currency) throw conflict(`This invoice is in ${o.currency.toUpperCase()}. Set their currency back to ${o.currency.toUpperCase()} first.`);
    await addEntry(tx, actor, o, { kind: 'correction', amount: -e.amount, reference: why, corrects: entryId });
    await audit(tx, actor, { action: 'partner.payment_corrected', resourceType: 'partner_order', resourceId: e.order_id, detail: { partnerId: o.partner_id, entryId, amount: e.amount, reason: why } });
    return { owed: o.owed + e.amount };
  });
}

export async function staffCancelOrder(sql: Sql, config: Config, actor: Actor, orderId: string): Promise<{ cancelled: true }> {
  requireHighRisk(actor, 'partners:manage');
  await sql.begin((tx) => cancelInvoiced(tx, config, actor, orderId));
  return { cancelled: true };
}

/** Staff record credit that they sent to the reseller's bank account instead. */
export async function payOutCredit(sql: Sql, actor: Actor, partnerId: string, raw: unknown, livemode: boolean): Promise<{ credit: number }> {
  requireHighRisk(actor, 'partners:manage');
  const input = PaymentInput.parse(raw);
  return sql.begin(async (tx) => {
    const [p] = await tx<{ currency: string }[]>`SELECT currency FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    if (!p) throw notFound('Partner');
    const same = await tx`SELECT 1 FROM partner_entries e WHERE e.partner_id = ${partnerId} AND e.livemode = ${livemode} AND e.kind = 'credit_paid' AND lower(e.reference) = lower(${input.reference}) AND NOT EXISTS (SELECT 1 FROM partner_entries x WHERE x.corrects = e.id)`;
    if (same.length) throw conflict('A payout with this reference is already recorded for this partner');
    const credit = await creditBalance(tx, partnerId, livemode, p.currency);
    if (input.amount > credit) throw invalid(`Only ${money(credit, p.currency)} of credit is left`);
    const entryId = await addEntry(tx, actor, { id: null, partner_id: partnerId, currency: p.currency, livemode }, { kind: 'credit_paid', amount: input.amount, reference: input.reference });
    await audit(tx, actor, { action: 'partner.credit_paid', resourceType: 'partner', resourceId: partnerId, detail: { entryId, amount: input.amount, currency: p.currency } });
    return { credit: credit - input.amount };
  });
}

export interface AccountSummary { currency: string; termsDays: number; creditLimit: number | null; owed: number; overdue: number; available: number | null; /** Below zero when credit already spent was taken back. */ credit: number; /** From before its currency changed. */ otherCredit: { currency: string; balance: number }[] }
async function summary(db: Db, partnerId: string, livemode: boolean): Promise<AccountSummary> {
  const [p] = await db<{ currency: string; terms_days: number; credit_limit: number | null }[]>`SELECT currency, terms_days, credit_limit FROM partners WHERE customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  const o = await owing(db, partnerId, livemode);
  return { currency: p.currency, termsDays: p.terms_days, creditLimit: p.credit_limit, ...o, available: p.credit_limit === null ? null : Math.max(0, p.credit_limit - o.owed), credit: await creditBalance(db, partnerId, livemode, p.currency),
    otherCredit: [...await db<{ currency: string; balance: number }[]>`SELECT currency, balance FROM partner_credit WHERE partner_id = ${partnerId} AND livemode = ${livemode} AND currency <> ${p.currency} AND balance <> 0 ORDER BY currency`] };
}

/** For the reseller, even while suspended or after it left: invoices stay due, so they stay visible. */
export async function accountSummary(db: Db, config: Config, actor: Actor, partnerId: string, livemode: boolean) {
  requirePartnersEnabled(config);
  await requireMembership(db, actor, partnerId, BILLING);
  const unpaid = await db<{ id: string; organisation_name: string; product: string; owed: number; due_at: Date; overdue: boolean; invoice_id: string; number: number; livemode: boolean }[]>`
    SELECT o.id, o.organisation_name, o.snapshot->'offer'->>'name' AS product, b.owed, o.due_at, o.due_at < now() AS overdue, i.id AS invoice_id, i.number, i.livemode
    FROM partner_order_balances b JOIN partner_orders o ON o.id = b.order_id JOIN customer_invoices i ON i.partner_order_id = o.id WHERE b.partner_id = ${partnerId} AND b.livemode = ${livemode} AND b.owed > 0 ORDER BY o.due_at LIMIT 200`;
  return { ...await summary(db, partnerId, livemode), howToPay: config.invoice.howToPay, unpaid: unpaid.map((u) => ({ ...u, invoiceNo: invoiceNumber(config, u.number, u.livemode) })) };
}

export async function staffAccount(db: Db, actor: Actor, partnerId: string, livemode: boolean) {
  requirePermission(actor, 'partners:read');
  const entries = await db<{ id: string; order_id: string | null; kind: string; currency: string; amount: number; reference: string; created_by: string; created_at: Date; corrected: boolean; product: string | null }[]>`
    SELECT e.id, e.order_id, e.kind, e.currency, e.amount, e.reference, e.created_by, e.created_at, EXISTS (SELECT 1 FROM partner_entries x WHERE x.corrects = e.id) AS corrected, o.snapshot->'offer'->>'name' AS product
    FROM partner_entries e LEFT JOIN partner_orders o ON o.id = e.order_id WHERE e.partner_id = ${partnerId} AND e.livemode = ${livemode} ORDER BY e.created_at DESC, e.id DESC LIMIT 200`;
  return { ...await summary(db, partnerId, livemode), entries: [...entries], returns: await waitingReturns(db, partnerId) };
}
