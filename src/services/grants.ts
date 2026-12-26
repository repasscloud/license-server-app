// Access a customer gives a partner beyond the licences that partner supplied. The partner asks, a
// manager of the customer decides the scope and level, and either can see and end it at any time.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { retryDeadlock, type Db, type Sql, type Tx } from '../db/client.ts';
import { longDate } from '../lib/dates.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { MANAGERS, requireFreshMfa, requireMembership, requirePartner, requirePartnersEnabled } from './access.ts';
import type { Actor } from './actor.ts';
import { audit } from './audit.ts';
import { enqueueEmail } from './email.ts';
import { checkRateLimits } from './rate-limit.ts';

export const LEVEL_TEXT = { view: 'see licences', support: 'see licences, download files and release devices', manage: 'manage licences, including activation keys' } as const;
const scope = z.enum(['licence', 'unit', 'organisation']);
const level = z.enum(['view', 'support', 'manage']);
export const RequestInput = z.object({ scope, level, reason: z.string().trim().min(3).max(500) }).strict();
const days = z.coerce.number().int().min(1).max(3650).optional();
export const DecisionInput = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('organisation'), level, days }).strict(),
  z.object({ scope: z.literal('unit'), unitId: z.string().min(1), level, days }).strict(),
  z.object({ scope: z.literal('licence'), licenseIds: z.array(z.string()).min(1, 'Choose at least one licence').max(500), level, days }).strict(),
]);

const nameOf = async (db: Db, id: string) => (await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${id}`)[0]!.name;

/** Tell the people who run an organisation. */
export async function emailManagers(tx: Tx, config: Config, customerId: string, key: string, templateKey: string, vars: Record<string, string>): Promise<void> {
  const people = await tx<{ id: string; email: string }[]>`
    SELECT u.id, u.email FROM customer_members m JOIN portal_users u ON u.id = m.portal_user_id WHERE m.customer_id = ${customerId} AND m.role IN ('owner', 'admin') AND u.status = 'active' LIMIT 20`;
  for (const p of people) await enqueueEmail(tx, config, { businessKey: `${key}:${p.id}`, templateKey, category: 'security', to: p.email, vars });
}

export async function requestAccess(sql: Sql, config: Config, actor: Actor, partnerId: string, customerId: string, raw: unknown): Promise<{ grantId: string }> {
  requirePartnersEnabled(config);
  const input = RequestInput.parse(raw);
  return sql.begin(async (tx) => {
    const partner = await requirePartner(tx, actor, partnerId, MANAGERS);
    const [rel] = await tx`SELECT 1 FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active' WHERE r.partner_id = ${partnerId} AND r.customer_id = ${customerId} AND r.status = 'active' FOR UPDATE OF r`;
    if (!rel) throw notFound('Customer');
    if ((await tx`SELECT 1 FROM access_grants WHERE partner_id = ${partnerId} AND customer_id = ${customerId} AND status = 'requested'`).length) throw conflict('You already have a request waiting for this customer');
    const rl = await checkRateLimits(tx, [{ key: `access-request:${partnerId}:${customerId}`, limit: 20, windowSeconds: 86_400 }]);
    if (!rl.allowed) throw new AppError('rate_limited', 'Too many requests to this customer today');
    const grantId = newId('agr');
    await tx`INSERT INTO access_grants (id, partner_id, customer_id, requested_scope, requested_level, reason, requested_by) VALUES (${grantId}, ${partnerId}, ${customerId}, ${input.scope}, ${input.level}, ${input.reason}, ${actor.id})`;
    await audit(tx, actor, { action: 'access.requested', resourceType: 'customer', resourceId: customerId, detail: { grantId, partnerId, scope: input.scope, level: input.level, reason: input.reason } });
    await emailManagers(tx, config, customerId, `access_requested:${grantId}`, 'access_requested', {
      partnerName: partner.name, organisationName: await nameOf(tx, customerId), levelText: LEVEL_TEXT[input.level], reason: input.reason, reviewUrl: new URL('/portal/access', config.publicBaseUrl).href,
    });
    return { grantId };
  });
}

interface Grant { id: string; partner_id: string; customer_id: string; status: string; scope: string | null; level: string | null; expires_at: Date | null }
/** The grant, locked, for a manager of the customer it concerns. */
async function customersGrant(tx: Tx, actor: Actor, grantId: string): Promise<Grant> {
  const [g] = await tx<Grant[]>`SELECT id, partner_id, customer_id, status, scope, level, expires_at FROM access_grants WHERE id = ${grantId} FOR UPDATE`;
  if (!g) throw notFound('Request');
  await requireMembership(tx, actor, g.customer_id, MANAGERS);
  return g;
}

async function tellBoth(tx: Tx, config: Config, g: Grant, change: string): Promise<void> {
  const vars = { partnerName: await nameOf(tx, g.partner_id), organisationName: await nameOf(tx, g.customer_id), change };
  const key = `access_changed:${g.id}:${newId('req')}`;
  await emailManagers(tx, config, g.customer_id, key, 'access_changed', vars);
  await emailManagers(tx, config, g.partner_id, `${key}:p`, 'access_changed', vars);
}

export async function approveAccess(sql: Sql, config: Config, actor: Actor, grantId: string, raw: unknown): Promise<void> {
  requirePartnersEnabled(config);
  await retryDeadlock(() => sql.begin(async (tx) => {
    const g = await customersGrant(tx, actor, grantId);
    requireFreshMfa(actor);
    if (g.status !== 'requested') throw conflict(`This request was already ${g.status === 'active' ? 'approved' : g.status}`);
    const input = DecisionInput.parse(raw);
    const [ok] = await tx`SELECT 1 FROM partner_relationships r JOIN partners p ON p.customer_id = r.partner_id AND p.status = 'approved'
                          WHERE r.partner_id = ${g.partner_id} AND r.customer_id = ${g.customer_id} AND r.status = 'active' FOR UPDATE OF r`;
    if (!ok) throw conflict('You no longer work with this partner');
    if (input.scope === 'unit' && !(await tx`SELECT 1 FROM organisation_units WHERE id = ${input.unitId} AND customer_id = ${g.customer_id} AND status = 'active'`).length) throw notFound('Region');
    const expiresAt = input.days ? new Date(Date.now() + input.days * 86_400_000) : null;
    if (input.scope === 'licence') {
      const added = await tx`INSERT INTO access_grant_licences (grant_id, license_id)
        SELECT ${grantId}, l.id FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id WHERE e.customer_id = ${g.customer_id}
          AND l.id IN (SELECT jsonb_array_elements_text(${tx.json(input.licenseIds as never)}::jsonb)) RETURNING license_id`;
      if (added.length !== new Set(input.licenseIds).size) throw notFound('Licence');
    }
    await tx`UPDATE access_grants SET status = 'active', scope = ${input.scope}, unit_id = ${input.scope === 'unit' ? input.unitId : null}, level = ${input.level},
             expires_at = ${expiresAt}, decided_by = ${actor.id}, decided_at = now() WHERE id = ${grantId}`;
    await audit(tx, actor, { action: 'access.approved', resourceType: 'customer', resourceId: g.customer_id, detail: { grantId, partnerId: g.partner_id, ...input, expiresAt } });
    const where = { organisation: 'the whole organisation', unit: 'one region', licence: 'the licences you chose' }[input.scope];
    await tellBoth(tx, config, g, `approved to ${LEVEL_TEXT[input.level]}, for ${where}${expiresAt ? `, until ${longDate(expiresAt)}` : ''}`);
  }));
}

export async function rejectAccess(sql: Sql, config: Config, actor: Actor, grantId: string): Promise<void> {
  await sql.begin(async (tx) => {
    const g = await customersGrant(tx, actor, grantId);
    if (g.status !== 'requested') throw conflict(`This request was already ${g.status === 'active' ? 'approved' : g.status}`);
    await tx`UPDATE access_grants SET status = 'rejected', decided_by = ${actor.id}, decided_at = now() WHERE id = ${grantId}`;
    await audit(tx, actor, { action: 'access.rejected', resourceType: 'customer', resourceId: g.customer_id, detail: { grantId, partnerId: g.partner_id } });
    await tellBoth(tx, config, g, 'request declined');
  });
}

/** Works at once and needs no code: taking access away must never be hard. */
export async function revokeAccess(sql: Sql, config: Config, actor: Actor, grantId: string, reason?: string): Promise<void> {
  await sql.begin(async (tx) => {
    const g = await customersGrant(tx, actor, grantId);
    if (g.status !== 'active') throw conflict('This access is not active');
    await tx`UPDATE access_grants SET status = 'revoked', revoked_at = now() WHERE id = ${grantId}`;
    await audit(tx, actor, { action: 'access.revoked', resourceType: 'customer', resourceId: g.customer_id, detail: { grantId, partnerId: g.partner_id, scope: g.scope, level: g.level, reason: reason?.slice(0, 500) ?? null } });
    await tellBoth(tx, config, g, 'ended');
  });
}

const RANK = { none: 0, view: 1, support: 2, manage: 3 } as const;
/** What a partner may do with the licences it supplied. Raising it needs a code; lowering it does not. */
export async function setSuppliedAccess(sql: Sql, actor: Actor, customerId: string, relationshipId: string, rawLevel: string): Promise<void> {
  const next = z.enum(['none', 'view', 'support', 'manage']).parse(rawLevel);
  await sql.begin(async (tx) => {
    await requireMembership(tx, actor, customerId, MANAGERS);
    const [r] = await tx<{ partner_id: string; supplied_access: keyof typeof RANK }[]>`SELECT partner_id, supplied_access FROM partner_relationships WHERE id = ${relationshipId} AND customer_id = ${customerId} AND status = 'active' FOR UPDATE`;
    if (!r) throw notFound('Partner');
    if (RANK[next] > RANK[r.supplied_access]) requireFreshMfa(actor);
    await tx`UPDATE partner_relationships SET supplied_access = ${next} WHERE id = ${relationshipId}`;
    await audit(tx, actor, { action: 'access.supplied_changed', resourceType: 'customer', resourceId: customerId, detail: { partnerId: r.partner_id, from: r.supplied_access, to: next } });
  });
}
