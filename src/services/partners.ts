// Becoming and staying a partner: applications, staff decisions, and the agreement each partner must accept.

import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db, Sql } from '../db/client.ts';
import { conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { KIND_TEXT, MANAGERS, requireMembership, requirePartnersEnabled, type PartnerKind } from './access.ts';
import { requireHighRisk, requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { normaliseEmail } from './customers.ts';
import { enqueueEmail } from './email.ts';
import { emailManagers } from './grants.ts';
import { endAllRelationships, returnRenewals } from './handover.ts';
import { createOrganisationIn } from './organisations.ts';

const kind = z.enum(['referral', 'sales', 'reseller']);
const optional = (max: number) => z.string().trim().max(max).optional().transform((v) => v || null);
const email = z.string().transform(normaliseEmail).pipe(z.email().max(254));
export const ApplicationInput = z.object({
  kind, supportEmail: email, about: z.string().trim().min(10, 'Tell us a little about your business').max(2000),
  website: optional(300).refine((v) => !v || /^https?:\/\/[^\s]+\.[^\s]+$/i.test(v), 'Enter the full web address, starting with https://'),
}).strict();

const nameOf = async (db: Db, id: string) => (await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${id}`)[0]!.name;

/** Apply for an organisation the person manages, or one created now. A rejected organisation may apply again. */
export async function applyAsPartner(sql: Sql, config: Config, actor: Actor, org: { customerId: string } | { create: unknown }, raw: unknown): Promise<{ partnerId: string }> {
  requirePartnersEnabled(config);
  const input = ApplicationInput.parse(raw);
  return sql.begin(async (tx) => {
    let partnerId: string;
    if ('customerId' in org) {
      partnerId = org.customerId;
      await requireMembership(tx, actor, partnerId, MANAGERS);
      const [c] = await tx<{ kind: string }[]>`SELECT kind FROM customers WHERE id = ${partnerId} FOR UPDATE`;
      if (c!.kind !== 'organisation') throw invalid('Only an organisation can be a partner');
    } else partnerId = await createOrganisationIn(tx, actor, org.create);
    const r = await tx`
      INSERT INTO partners (customer_id, kind, status, support_email, website, about, applied_by) VALUES (${partnerId}, ${input.kind}, 'applied', ${input.supportEmail}, ${input.website}, ${input.about}, ${actor.id})
      ON CONFLICT (customer_id) DO UPDATE SET kind = EXCLUDED.kind, status = 'applied', support_email = EXCLUDED.support_email, website = EXCLUDED.website, about = EXCLUDED.about,
        applied_by = EXCLUDED.applied_by, decision_reason = NULL, decided_at = NULL WHERE partners.status = 'rejected' RETURNING customer_id`;
    if (!r.length) throw conflict('This organisation has already applied');
    await audit(tx, actor, { action: 'partner.applied', resourceType: 'partner', resourceId: partnerId, detail: { kind: input.kind } });
    await enqueueEmail(tx, config, { businessKey: `partner_application:${partnerId}:${newId('req')}`, templateKey: 'partner_application', to: config.supportEmail,
      vars: { organisationName: await nameOf(tx, partnerId), kindText: KIND_TEXT[input.kind], reviewUrl: new URL(`/admin/partners/${partnerId}`, config.publicBaseUrl).href } });
    return { partnerId };
  });
}

// ---------------------------------------------------------------------------------------------
// Staff decisions
// ---------------------------------------------------------------------------------------------

type Status = 'applied' | 'approved' | 'rejected' | 'suspended' | 'terminated';
const MOVES: Record<string, { from: Status[]; to: Status; said: string; next: string; careful: boolean; final?: boolean }> = {
  approve: { from: ['applied'], to: 'approved', said: 'approved', next: 'Sign in, set up your authenticator app and accept the partner agreement to start.', careful: true },
  reject: { from: ['applied'], to: 'rejected', said: 'not approved', next: 'You can apply again when your situation changes.', careful: false },
  suspend: { from: ['approved'], to: 'suspended', said: 'suspended', next: 'You cannot use the partner workspace for now. Your customers\' licences keep working.', careful: false },
  terminate: { from: ['approved', 'suspended'], to: 'terminated', said: 'ended', next: 'Your customers\' licences keep working, and we look after them now. You can still see and pay what you owe.', careful: false, final: true },
  reinstate: { from: ['suspended'], to: 'approved', said: 'active again', next: 'You can use the partner workspace again.', careful: true },
};
export const DecisionInput = z.object({ decision: z.enum(['approve', 'reject', 'suspend', 'reinstate', 'terminate']), reason: z.string().trim().min(3).max(500) }).strict();

export async function decidePartner(sql: Sql, config: Config, actor: Actor, partnerId: string, raw: unknown): Promise<{ partnerId: string; status: Status }> {
  requirePermission(actor, 'partners:manage');
  const input = DecisionInput.parse(raw);
  const move = MOVES[input.decision]!;
  // Letting someone in needs a fresh code. Stopping someone must never be slowed down.
  // Neither must a partnership end by accident.
  if (move.careful || move.final) requireHighRisk(actor, 'partners:manage');
  return sql.begin(async (tx) => {
    const [p] = await tx<{ status: Status; kind: PartnerKind }[]>`SELECT status, kind FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    if (!p) throw notFound('Partner');
    if (!move.from.includes(p.status)) throw conflict(`A partner that is ${p.status} cannot be changed that way`);
    if (move.careful && !(await tx<{ id: string | null }[]>`SELECT current_partner_agreement(${p.kind}) AS id`)[0]!.id) throw conflict(`Publish the ${KIND_TEXT[p.kind]} agreement first`);
    await tx`UPDATE partners SET status = ${move.to}, decision_reason = ${input.reason}, decided_at = now() WHERE customer_id = ${partnerId}`;
    await audit(tx, actor, { action: `partner.${input.decision}`, resourceType: 'partner', resourceId: partnerId, detail: { from: p.status, to: move.to, reason: input.reason } });
    if (move.final) await endAllRelationships(tx, config, actor, partnerId, input.reason);
    await emailManagers(tx, config, partnerId, `partner_decision:${partnerId}:${newId('req')}`, 'partner_decision', { organisationName: await nameOf(tx, partnerId), kindText: KIND_TEXT[p.kind], decision: move.said, nextStep: move.next });
    return { partnerId, status: move.to };
  });
}

export const PartnerUpdate = z.object({ kind: kind.optional(), supportEmail: email.optional(), currency: z.string().regex(/^[A-Za-z]{3}$/).transform((s) => s.toLowerCase()).optional() }).strict();
/** Staff may correct the support address or move a partner to another kind, which has its own agreement to accept. */
export async function updatePartner(sql: Sql, actor: Actor, partnerId: string, raw: unknown): Promise<{ partnerId: string; kind: string; supportEmail: string | null; currency: string }> {
  requireHighRisk(actor, 'partners:manage');
  const input = PartnerUpdate.parse(raw);
  return sql.begin(async (tx) => {
    const [p] = await tx<{ kind: string; support_email: string | null; currency: string; terms_days: number }[]>`SELECT kind, support_email, currency, terms_days FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    if (!p) throw notFound('Partner');
    // Limits and invoices are amounts in the old currency, and only resellers have them.
    const change = (input.currency ?? p.currency) !== p.currency || (p.kind === 'reseller' && (input.kind ?? p.kind) !== 'reseller'); // going back to reselling is always possible
    if (change && (await tx`SELECT 1 FROM partner_returns WHERE partner_id = ${partnerId} AND status IN ('requested', 'customer')`).length) throw conflict('Decide the return that this partner is waiting for first');
    if (change && (p.terms_days > 0 || (await tx`SELECT 1 FROM partner_order_balances WHERE partner_id = ${partnerId} AND owed > 0`).length || (await tx`SELECT 1 FROM partner_credit WHERE partner_id = ${partnerId} AND currency = ${p.currency} AND balance <> 0`).length)) throw conflict('Set this partner back to paying with each order, settle its invoices and pay out its credit before you change its kind or currency');
    await tx`UPDATE partners SET kind = ${input.kind ?? p.kind}, support_email = ${input.supportEmail ?? p.support_email}, currency = ${input.currency ?? p.currency} WHERE customer_id = ${partnerId}`;
    if (p.kind === 'reseller' && (input.kind ?? p.kind) !== 'reseller') await returnRenewals(tx, actor, partnerId);
    await audit(tx, actor, { action: 'partner.updated', resourceType: 'partner', resourceId: partnerId, detail: { kindFrom: p.kind, kindTo: input.kind ?? p.kind, currencyFrom: p.currency, currencyTo: input.currency ?? p.currency, supportEmailChanged: !!input.supportEmail && input.supportEmail !== p.support_email } });
    return { partnerId, kind: input.kind ?? p.kind, supportEmail: input.supportEmail ?? p.support_email, currency: input.currency ?? p.currency };
  });
}

export async function listPartners(db: Db, actor: Actor, livemode: boolean) {
  requirePermission(actor, 'partners:read');
  return [...await db<{ customer_id: string; name: string; kind: PartnerKind; status: Status; created_at: Date; customers: number; accepted: boolean; currency: string; owed: number; overdue: number; commission: { currency: string; owed: number }[] }[]>`
    SELECT p.customer_id, coalesce(c.organisation_name, c.display_name) AS name, p.kind, p.status, p.created_at, p.currency,
      (SELECT coalesce(sum(owed), 0)::bigint FROM partner_order_balances WHERE partner_id = p.customer_id AND livemode = ${livemode}) AS owed,
      (SELECT coalesce(sum(owed), 0)::bigint FROM partner_order_balances WHERE partner_id = p.customer_id AND livemode = ${livemode} AND due_at < now()) AS overdue,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('currency', y.currency, 'owed', y.owed) ORDER BY y.currency), '[]') FROM (SELECT currency, sum(amount)::bigint AS owed FROM (
        SELECT currency, amount FROM partner_commission_values WHERE partner_id = p.customer_id AND livemode = ${livemode} AND earned_at <= now()
        UNION ALL SELECT currency, -amount FROM commission_payments WHERE partner_id = p.customer_id AND livemode = ${livemode}) z GROUP BY currency HAVING sum(amount) > 0) y) AS commission,
      (SELECT count(*)::int FROM partner_relationships r WHERE r.partner_id = p.customer_id AND r.status = 'active') AS customers,
      EXISTS (SELECT 1 FROM partner_agreement_acceptances x WHERE x.partner_id = p.customer_id AND x.agreement_id = current_partner_agreement(p.kind)) AS accepted
    FROM partners p JOIN customers c ON c.id = p.customer_id ORDER BY p.status = 'applied' DESC, lower(coalesce(c.organisation_name, c.display_name))`];
}

export async function getPartner(db: Db, actor: Actor, partnerId: string) {
  requirePermission(actor, 'partners:read');
  const [p] = await db<{ customer_id: string; name: string; kind: PartnerKind; status: Status; support_email: string | null; website: string | null; about: string | null; tax_id: string | null; country: string | null; applied_by: string | null; decision_reason: string | null; created_at: Date; currency: string }[]>`
    SELECT p.currency, p.customer_id, coalesce(c.organisation_name, c.display_name) AS name, p.kind, p.status, p.support_email, p.website, p.about, c.tax_id, c.country, u.email AS applied_by, p.decision_reason, p.created_at
    FROM partners p JOIN customers c ON c.id = p.customer_id LEFT JOIN portal_users u ON u.id = p.applied_by WHERE p.customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  const acceptances = await db<{ kind: string; version: number; title: string; accepted_email: string; accepted_name: string; accepted_at: Date }[]>`
    SELECT a.kind, a.version, a.title, x.accepted_email, x.accepted_name, x.accepted_at FROM partner_agreement_acceptances x JOIN partner_agreements a ON a.id = x.agreement_id WHERE x.partner_id = ${partnerId} ORDER BY x.accepted_at DESC`;
  const customers = await db<{ customer_id: string; name: string; status: string; created_at: Date }[]>`
    SELECT r.customer_id, coalesce(c.organisation_name, c.display_name) AS name, r.status, r.created_at FROM partner_relationships r JOIN customers c ON c.id = r.customer_id WHERE r.partner_id = ${partnerId} ORDER BY r.created_at DESC LIMIT 200`;
  return { ...p, acceptances: [...acceptances], customers: [...customers] };
}

// ---------------------------------------------------------------------------------------------
// Agreements
// ---------------------------------------------------------------------------------------------

export interface Agreement { id: string; kind: PartnerKind; version: number; title: string; body: string; changes: string | null; status: 'draft' | 'published'; published_at: Date | null }

export async function listAgreements(db: Db, actor: Actor) {
  requirePermission(actor, 'partners:read');
  return [...await db<(Agreement & { accepted: number })[]>`
    SELECT a.id, a.kind, a.version, a.title, a.body, a.changes, a.status, a.published_at, (SELECT count(*)::int FROM partner_agreement_acceptances x WHERE x.agreement_id = a.id) AS accepted
    FROM partner_agreements a ORDER BY a.kind, a.version DESC`];
}

export const AgreementDraft = z.object({ title: z.string().trim().min(3).max(200), body: z.string().transform((s) => s.replace(/\r\n?/g, '\n').trim()).pipe(z.string().min(100).max(100_000)), changes: optional(1000) }).strict();
/** The one draft of a kind: changed in place, or started as the next version. */
export async function saveAgreementDraft(sql: Sql, actor: Actor, rawKind: string, raw: unknown): Promise<{ agreementId: string; version: number }> {
  requirePermission(actor, 'partners:manage');
  const k = kind.parse(rawKind);
  const input = AgreementDraft.parse(raw);
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(727274010)`;
    const [d] = await tx<{ id: string; version: number }[]>`UPDATE partner_agreements SET title = ${input.title}, body = ${input.body}, changes = ${input.changes} WHERE kind = ${k} AND status = 'draft' RETURNING id, version`;
    const [r] = d ? [d] : await tx<{ id: string; version: number }[]>`
      INSERT INTO partner_agreements (id, kind, version, title, body, changes) SELECT ${newId('agv')}, ${k}, coalesce(max(version), 0) + 1, ${input.title}, ${input.body}, ${input.changes} FROM partner_agreements WHERE kind = ${k} RETURNING id, version`;
    await audit(tx, actor, { action: 'partner.agreement_drafted', resourceType: 'partner_agreement', resourceId: r!.id, detail: { kind: k, version: r!.version } });
    return { agreementId: r!.id, version: r!.version };
  });
}

/** From now on every partner of this kind must accept it before using the workspace. */
export async function publishAgreement(sql: Sql, config: Config, actor: Actor, agreementId: string): Promise<{ agreementId: string; version: number }> {
  requireHighRisk(actor, 'partners:manage');
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(727274010)`;
    const [a] = await tx<Agreement[]>`SELECT * FROM partner_agreements WHERE id = ${agreementId} FOR UPDATE`;
    if (!a) throw notFound('Agreement');
    if (a.status !== 'draft') throw conflict('This version is already published');
    if (a.version > 1 && !a.changes) throw invalid('Say what changed, so partners know what they are accepting');
    await tx`UPDATE partner_agreements SET status = 'published', published_at = now() WHERE id = ${agreementId}`;
    await audit(tx, actor, { action: 'partner.agreement_published', resourceType: 'partner_agreement', resourceId: agreementId, detail: { kind: a.kind, version: a.version } });
    const partners = await tx<{ customer_id: string }[]>`SELECT customer_id FROM partners WHERE kind = ${a.kind} AND status = 'approved'`;
    for (const p of partners) await emailManagers(tx, config, p.customer_id, `agreement:${agreementId}:${p.customer_id}`, 'partner_agreement_updated', {
      agreementTitle: a.title, version: String(a.version), changes: a.changes ?? 'This is the first version.', organisationName: await nameOf(tx, p.customer_id),
      reviewUrl: new URL(`/portal/partner/${p.customer_id}/agreement`, config.publicBaseUrl).href,
    });
    return { agreementId, version: a.version };
  });
}

/** What a partner must accept now, and what it accepted before. For anyone in the partner's team. */
export async function partnerAgreement(db: Db, config: Config, actor: Actor, partnerId: string) {
  requirePartnersEnabled(config);
  const role = await requireMembership(db, actor, partnerId, ['owner', 'admin', 'billing', 'member']);
  const [p] = await db<{ kind: PartnerKind; status: Status; name: string }[]>`SELECT p.kind, p.status, coalesce(c.organisation_name, c.display_name) AS name FROM partners p JOIN customers c ON c.id = p.customer_id WHERE p.customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  const [current] = await db<Agreement[]>`SELECT id, kind, version, title, body, changes, status, published_at FROM partner_agreements WHERE id = current_partner_agreement(${p.kind})`;
  const accepted = await db<{ agreement_id: string; title: string; version: number; accepted_name: string; accepted_at: Date }[]>`
    SELECT x.agreement_id, a.title, a.version, x.accepted_name, x.accepted_at FROM partner_agreement_acceptances x JOIN partner_agreements a ON a.id = x.agreement_id WHERE x.partner_id = ${partnerId} ORDER BY x.accepted_at DESC`;
  return { ...p, role, current: current ?? null, accepted: [...accepted], upToDate: !!current && accepted.some((x) => x.agreement_id === current.id) };
}

export async function acceptAgreement(sql: Sql, config: Config, actor: Actor, partnerId: string, agreementId: string, rawName: string): Promise<void> {
  requirePartnersEnabled(config);
  const name = z.string().trim().min(2, 'Enter your full name').max(200).parse(rawName);
  await sql.begin(async (tx) => {
    await requireMembership(tx, actor, partnerId, MANAGERS);
    if (!actor.mfaAt) throw invalid('Enter your authenticator code first');
    const [p] = await tx<{ kind: PartnerKind; status: Status }[]>`SELECT kind, status FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    if (p?.status !== 'approved') throw conflict('Your partner account is not active');
    // Exactly the version they read: a newer one published meanwhile has to be read first.
    const [cur] = await tx<{ id: string | null }[]>`SELECT current_partner_agreement(${p.kind}) AS id`;
    if (cur!.id !== agreementId) throw conflict('This agreement was updated while you were reading. Please read the new version.');
    const r = await tx`INSERT INTO partner_agreement_acceptances (partner_id, agreement_id, accepted_by, accepted_email, accepted_name) VALUES (${partnerId}, ${agreementId}, ${actor.id}, ${actor.label}, ${name}) ON CONFLICT DO NOTHING RETURNING partner_id`;
    if (r.length) await audit(tx, actor, { action: 'partner.agreement_accepted', resourceType: 'partner', resourceId: partnerId, detail: { agreementId } });
  });
}
