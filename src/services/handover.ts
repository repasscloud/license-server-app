// Who looks after a licence, and what happens when a customer and a partner stop working together.
// The supplier of a licence is history and never changes. Support and renewals can move, each by its own decision of the customer.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { retryDeadlock, type Db, type Sql, type Tx } from '../db/client.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { MANAGERS, requireFreshMfa, requireMembership, requirePartnersEnabled } from './access.ts';
import { requirePermission, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { emailManagers } from './grants.ts';
import { lockReplacementChains } from './licensing.ts';

type Duty = 'support' | 'renewals';
const DUTY_TEXT: Record<Duty | 'both', string> = { support: 'support', renewals: 'renewals', both: 'support and renewals' };
const VENDOR = 'RePass Cloud';
const reasonText = z.string().trim().min(1, 'Say why').max(500);

export const MoveInput = z.object({
  /** `both` hands over the whole licence, as when a customer changes partner. */
  duty: z.enum(['support', 'renewals', 'both']),
  /** A partner the customer already works with, or `direct` for RePass Cloud. */
  to: z.string().min(1),
  licenseIds: z.array(z.string()).min(1, 'Choose at least one licence').max(500),
  reason: reasonText,
}).strict();

const nameOf = async (db: Db, id: string | null) => (id ? (await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${id}`)[0]!.name : VENDOR);

/** Write the new responsibility and its history. Licences already with `to` are left alone, and so are ones that `onlyFrom` no longer has once they are locked. */
async function assign(tx: Tx, actor: Actor, duty: Duty, entitlementIds: string[], to: string | null, by: 'customer' | 'partner' | 'staff', reason: string, onlyFrom: string | null = null): Promise<{ id: string; from: string | null }[]> {
  const col = duty === 'support' ? tx`support_by` : tx`renewal_by`;
  const moved = await tx<{ id: string; from: string | null }[]>`SELECT id, ${col} AS from FROM entitlements WHERE id IN (SELECT jsonb_array_elements_text(${tx.json(entitlementIds)}::jsonb)) AND ${col} IS DISTINCT FROM ${to}::text AND (${onlyFrom}::text IS NULL OR ${col} = ${onlyFrom}) ORDER BY id FOR UPDATE`;
  for (const m of moved) {
    await tx`UPDATE entitlements SET ${col} = ${to} WHERE id = ${m.id}`;
    await tx`INSERT INTO licence_handovers (id, entitlement_id, duty, from_partner, to_partner, decided_by, actor, reason) VALUES (${newId('lho')}, ${m.id}, ${duty}, ${m.from}, ${to}, ${by}, ${actor.label}, ${reason})`;
  }
  return [...moved];
}

/** The customer chooses who supports, or renews, some of its licences, or both at once. Past sales and commission never move. */
export async function moveDuty(sql: Sql, config: Config, actor: Actor, customerId: string, raw: unknown): Promise<{ moved: number }> {
  requirePartnersEnabled(config);
  const input = MoveInput.parse(raw);
  return retryDeadlock(() => sql.begin(async (tx) => {
    await requireMembership(tx, actor, customerId, MANAGERS);
    requireFreshMfa(actor);
    const to = input.to === 'direct' ? null : input.to;
    if (to) {
      const [p] = await tx<{ status: string; kind: string }[]>`SELECT CASE WHEN c.status = 'active' THEN p.status ELSE c.status END AS status, p.kind FROM partner_relationships r JOIN partners p ON p.customer_id = r.partner_id JOIN customers c ON c.id = r.partner_id WHERE r.partner_id = ${to} AND r.customer_id = ${customerId} AND r.status = 'active' FOR SHARE OF r, p`;
      if (!p) throw notFound('Partner');
      if (p.status !== 'approved') throw conflict('This partner is not active at the moment');
    }
    const ids = [...new Set(input.licenseIds)];
    const find = (l: string[]) => tx<{ id: string; license_id: string }[]>`SELECT e.id, l.id AS license_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE e.customer_id = ${customerId} AND l.id IN (SELECT jsonb_array_elements_text(${tx.json(l)}::jsonb))`;
    const ents = [...await find(ids)];
    if (ents.length !== ids.length) throw notFound('Licence');
    const moved: { id: string; from: string | null }[] = [];
    for (const duty of input.duty === 'both' ? ['support', 'renewals'] as const : [input.duty]) {
      // One payment renews every licence of a subscription, so their renewals move together.
      const paid = duty === 'renewals' ? await tx<{ id: string; license_id: string }[]>`SELECT e.id, l.id AS license_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE e.customer_id = ${customerId} AND e.subscription_id IN (SELECT x.subscription_id FROM entitlements x JOIN licenses y ON y.entitlement_id = x.id WHERE y.id IN (SELECT jsonb_array_elements_text(${tx.json(ids)}::jsonb)))` : [];
      for (const e of paid) if (!ents.some((x) => x.id === e.id)) ents.push(e);
      // Licences that these replaced, or that replaced them, follow: restoring an old one must not undo the customer's decision.
      const chain = await lockReplacementChains(tx, [...new Set([...ids, ...paid.map((e) => e.license_id)])]);
      const now = (await assign(tx, actor, duty, chain.map((e) => e.entitlement_id), to, 'customer', input.reason)).filter((m) => ents.some((e) => e.id === m.id));
      if (now.length) await audit(tx, actor, { action: `licence.${duty}_moved`, resourceType: 'customer', resourceId: customerId, detail: { to: to ?? 'direct', from: [...new Set(now.map((m) => m.from ?? 'direct'))], licenseIds: now.map((m) => ents.find((e) => e.id === m.id)!.license_id), reason: input.reason } });
      for (const m of now) if (!moved.some((x) => x.id === m.id && x.from === m.from)) moved.push(m);
    }
    if (!moved.length) throw conflict('Nothing to change: they already look after these licences');
    const key = `licence_handover:${newId('req')}`, toName = await nameOf(tx, to), organisationName = await nameOf(tx, customerId);
    const one = (rows: typeof moved) => [...new Set(rows.map((r) => r.id))];
    const send = async (who: string, rows: typeof moved, from: string, now: string) => emailManagers(tx, config, who, `${key}:${who}`, 'licence_handover', {
      duty: DUTY_TEXT[input.duty], organisationName, count: one(rows).length === 1 ? 'one licence' : `${one(rows).length} licences`, fromName: from, toName: now, licenceIds: one(rows).map((r) => ents.find((e) => e.id === r)!.license_id).join(', ') });
    const before = [...new Set(moved.map((m) => m.from))];
    await send(customerId, moved, (await Promise.all(before.map((b) => nameOf(tx, b)))).join(', '), toName);
    // A partner hears about its own licences only, and never who came before or after it.
    if (to) await send(to, moved, 'someone else', toName);
    for (const b of before) if (b) await send(b, moved.filter((m) => m.from === b), await nameOf(tx, b), 'someone else');
    return { moved: one(moved).length };
  }));
}

/** Stop working together. Licences keep working, and we look after them until the customer chooses someone. */
async function close(tx: Tx, config: Config, actor: Actor, r: { id: string; partner_id: string; customer_id: string }, by: 'customer' | 'partner' | 'staff', reason: string): Promise<void> {
  await tx`UPDATE partner_relationships SET status = 'ended', ended_at = now(), ended_reason = ${reason} WHERE id = ${r.id}`;
  await tx`UPDATE access_grants SET status = CASE status WHEN 'active' THEN 'revoked' ELSE 'rejected' END, revoked_at = CASE status WHEN 'active' THEN now() END WHERE partner_id = ${r.partner_id} AND customer_id = ${r.customer_id} AND status IN ('active', 'requested')`;
  for (const duty of ['support', 'renewals'] as const) {
    // Again until none is left: waiting for a licence can reveal the one that just replaced it.
    for (;;) {
      const rows = await tx<{ id: string }[]>`SELECT id FROM entitlements WHERE customer_id = ${r.customer_id} AND ${duty === 'support' ? tx`support_by` : tx`renewal_by`} = ${r.partner_id}`;
      if (!rows.length) break;
      await assign(tx, actor, duty, rows.map((x) => x.id), null, by, 'They no longer work together', r.partner_id);
    }
  }
  await audit(tx, actor, { action: 'partner.relationship_ended', resourceType: 'customer', resourceId: r.customer_id, detail: { partnerId: r.partner_id, relationshipId: r.id, by, reason } });
  const vars = { partnerName: await nameOf(tx, r.partner_id), organisationName: await nameOf(tx, r.customer_id) };
  await emailManagers(tx, config, r.customer_id, `partner_ended:${r.id}`, 'partner_ended', vars);
  if (by !== 'staff') await emailManagers(tx, config, r.partner_id, `partner_ended:${r.id}:p`, 'partner_ended', vars);
}

/** Either side can end it, without a code: leaving must never be hard. */
export async function endRelationship(sql: Sql, config: Config, actor: Actor, which: { relationshipId: string; customerId: string } | { relationshipId: string; partnerId: string }, rawReason: string): Promise<void> {
  requirePartnersEnabled(config);
  const reason = reasonText.parse(rawReason);
  await retryDeadlock(() => sql.begin(async (tx) => {
    const [w] = await tx<{ partner_id: string }[]>`SELECT partner_id FROM partner_relationships WHERE id = ${which.relationshipId}`;
    if (!w) throw notFound('Partner');
    // The partner first, as when an order is placed, so an order cannot slip in between.
    await tx`SELECT 1 FROM partners WHERE customer_id = ${w.partner_id} FOR UPDATE`;
    const [r] = await tx<{ id: string; partner_id: string; customer_id: string; status: string }[]>`SELECT id, partner_id, customer_id, status FROM partner_relationships WHERE id = ${which.relationshipId} FOR UPDATE`;
    await requireMembership(tx, actor, 'customerId' in which ? r!.customer_id : r!.partner_id, MANAGERS);
    if ('customerId' in which ? which.customerId !== r!.customer_id : which.partnerId !== r!.partner_id) throw notFound('Partner');
    if (r!.status !== 'active') throw conflict('This has already ended');
    await close(tx, config, actor, r!, 'customerId' in which ? 'customer' : 'partner', reason);
  }));
}

/** A partner that ended, or stopped being a reseller, hands its renewals to us. The caller holds the partner's row. */
export async function returnRenewals(tx: Tx, actor: Actor, partnerId: string, why = 'This partner no longer sells licences itself'): Promise<void> {
  for (;;) {
    const rows = await tx<{ id: string }[]>`SELECT id FROM entitlements WHERE renewal_by = ${partnerId}`;
    if (!rows.length) return;
    await assign(tx, actor, 'renewals', rows.map((r) => r.id), null, 'staff', why, partnerId);
  }
}

/** Staff ended the partner: every customer keeps its licences. The caller holds the partner's row. */
export async function endAllRelationships(tx: Tx, config: Config, actor: Actor, partnerId: string, reason: string): Promise<number> {
  const rels = await tx<{ id: string; partner_id: string; customer_id: string }[]>`SELECT id, partner_id, customer_id FROM partner_relationships WHERE partner_id = ${partnerId} AND status = 'active' ORDER BY id FOR UPDATE`;
  for (const r of rels) await close(tx, config, actor, r, 'staff', reason);
  await returnRenewals(tx, actor, partnerId, reason);
  await tx`UPDATE partner_invitations SET status = 'cancelled' WHERE partner_id = ${partnerId} AND status = 'pending'`;
  return rels.length;
}

export interface HandoverRow { license_id: string; duty: Duty; from_name: string; to_name: string; reason: string; actor: string; created_at: Date }
/** For the customer's managers. */
export async function handoverHistory(db: Db, actor: Actor, customerId: string): Promise<HandoverRow[]> {
  await requireMembership(db, actor, customerId, MANAGERS);
  return [...await db<HandoverRow[]>`
    SELECT l.id AS license_id, h.duty, coalesce(f.organisation_name, f.display_name, ${VENDOR}) AS from_name, coalesce(t.organisation_name, t.display_name, ${VENDOR}) AS to_name, h.reason, h.actor, h.created_at
    FROM licence_handovers h JOIN entitlements e ON e.id = h.entitlement_id JOIN licenses l ON l.entitlement_id = e.id LEFT JOIN customers f ON f.id = h.from_partner LEFT JOIN customers t ON t.id = h.to_partner
    WHERE e.customer_id = ${customerId} ORDER BY h.created_at DESC, h.id DESC LIMIT 50`];
}

export interface PartnerLicenceRow { licence: string; customer: string; product: string; status: string; supplied_by: string; support_by: string; renewal_by: string; expires_at: Date | null; created_at: Date }
/** For staff: every licence a partner supplied or looks after. */
export async function partnerLicences(db: Db, actor: Actor, partnerId: string): Promise<PartnerLicenceRow[]> {
  requirePermission(actor, 'partners:read');
  return [...await db<PartnerLicenceRow[]>`
    SELECT l.id AS licence, coalesce(c.organisation_name, c.display_name) AS customer, p.name || ' ' || m.major_version || ' ' || ep.display_name AS product, e.status,
      coalesce(s.organisation_name, s.display_name, ${VENDOR}) AS supplied_by, coalesce(h.organisation_name, h.display_name, ${VENDOR}) AS support_by, coalesce(r.organisation_name, r.display_name, ${VENDOR}) AS renewal_by, e.expires_at, e.created_at
    FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id JOIN customers c ON c.id = e.customer_id JOIN product_majors m ON m.id = e.product_major_id JOIN products p ON p.id = m.product_id JOIN product_edition_policies ep ON ep.id = e.edition_policy_id
      LEFT JOIN customers s ON s.id = e.supplied_by LEFT JOIN customers h ON h.id = e.support_by LEFT JOIN customers r ON r.id = e.renewal_by
    WHERE ${partnerId} IN (e.supplied_by, e.support_by, e.renewal_by) ORDER BY e.created_at DESC LIMIT 5000`];
}
