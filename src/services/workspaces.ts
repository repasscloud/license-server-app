// What each side of the portal lists. Every query here checks who is asking first.

import { returnsToAnswer, type ReturnToAnswer } from './partner-returns.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/client.ts';
import { handoverHistory, type HandoverRow } from './handover.ts';
import { AppError, notFound } from '../lib/errors.ts';
import { MANAGERS, partnerCap, requireMembership, requirePartner, requirePartnersEnabled, type Role } from './access.ts';
import type { Actor } from './actor.ts';
import { listCustomerEntitlements } from './customers.ts';

export interface Workspace { partnerId: string; name: string; role: Role; status: string; kind: 'referral' | 'sales' | 'reseller' }

/** The partner organisations this person works for. Empty while the programme is off. */
export async function partnerWorkspaces(db: Db, config: Config, actor: Actor): Promise<Workspace[]> {
  if (!config.partnersEnabled || actor.type !== 'customer') return [];
  return [...await db<Workspace[]>`
    SELECT p.customer_id AS "partnerId", coalesce(c.organisation_name, c.display_name) AS name, m.role, p.status, p.kind
    FROM partners p JOIN customers c ON c.id = p.customer_id AND c.status = 'active' JOIN customer_members m ON m.customer_id = p.customer_id AND m.portal_user_id = ${actor.id}
    WHERE p.status <> 'rejected' ORDER BY name`];
}

/** Opening a partner workspace: a member of an approved partner, signed in with an authenticator. */
export async function openPartnerWorkspace(db: Db, config: Config, actor: Actor, partnerId: string, roles: readonly Role[] = ['owner', 'admin', 'billing', 'member']) {
  requirePartnersEnabled(config);
  const partner = await requirePartner(db, actor, partnerId, roles);
  if (!actor.mfaAt) throw new AppError('forbidden', 'Working for a partner needs your authenticator code.');
  const role = await requireMembership(db, actor, partnerId, roles);
  return { ...partner, id: partnerId, role };
}

export async function partnerCustomers(db: Db, config: Config, actor: Actor, partnerId: string) {
  await openPartnerWorkspace(db, config, actor, partnerId);
  const customers = await db<{ customer_id: string; name: string; since: Date; licences: number; waiting: boolean }[]>`
    SELECT r.customer_id, coalesce(c.organisation_name, c.display_name) AS name, r.created_at AS since,
      (SELECT count(*)::int FROM partner_licence_access a WHERE a.partner_id = r.partner_id AND a.customer_id = r.customer_id) AS licences,
      EXISTS (SELECT 1 FROM access_grants g WHERE g.partner_id = r.partner_id AND g.customer_id = r.customer_id AND g.status = 'requested') AS waiting
    FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active' WHERE r.partner_id = ${partnerId} AND r.status = 'active' ORDER BY lower(coalesce(c.organisation_name, c.display_name))`;
  const invitations = await db<{ id: string; email: string; organisation_name: string; expires_at: Date }[]>`
    SELECT id, email, organisation_name, expires_at FROM partner_invitations WHERE partner_id = ${partnerId} AND status = 'pending' AND expires_at > now() ORDER BY created_at DESC LIMIT 100`;
  return { customers: [...customers], invitations: [...invitations] };
}

/** One customer as this partner may see it: the licences within its reach, never who else supplies the customer. */
export async function partnerCustomer(db: Db, config: Config, actor: Actor, partnerId: string, customerId: string) {
  const ws = await openPartnerWorkspace(db, config, actor, partnerId);
  const [c] = await db<{ relationship_id: string; name: string; since: Date }[]>`
    SELECT r.id AS relationship_id, coalesce(c.organisation_name, c.display_name) AS name, r.created_at AS since FROM partner_relationships r JOIN customers c ON c.id = r.customer_id AND c.status = 'active'
    WHERE r.partner_id = ${partnerId} AND r.customer_id = ${customerId} AND r.status = 'active'`;
  if (!c) throw notFound('Customer');
  const cap = partnerCap(ws.role);
  const licences = (await listCustomerEntitlements(db, customerId, { partnerId })).map((l) => ({
    ...l, access: Math.min(l.access_level, cap), suppliedByUs: l.supplied_by === partnerId, supportedByUs: l.support_by === partnerId, renewedByUs: l.renewal_by === partnerId,
    supplied_by: null, supplier_name: null, support_by: null, support_name: null, support_email: null, renewal_by: null, renewal_name: null,
  }));
  const grants = await db<{ id: string; status: string; requested_scope: string; requested_level: string; scope: string | null; level: string | null; expires_at: Date | null; created_at: Date }[]>`
    SELECT id, status, requested_scope, requested_level, scope, level, expires_at, created_at FROM access_grants
    WHERE partner_id = ${partnerId} AND customer_id = ${customerId} ORDER BY created_at DESC LIMIT 20`;
  return { workspace: ws, ...c, licences, grants: [...grants] };
}

export interface AccessOverview {
  customerId: string; name: string;
  units: { id: string; name: string }[];
  partners: { id: string; partner_id: string; name: string; since: Date; supplied_access: string; kind: string; status: string; support_email: string | null; licences: number; supports: number }[];
  grants: { id: string; partner_name: string; status: string; requested_scope: string; requested_level: string; reason: string; asked_by: string; scope: string | null; level: string | null; unit_name: string | null; licences: number; expires_at: Date | null; created_at: Date }[];
  licences: { license_id: string; label: string; support: string; renewals: string }[];
  history: HandoverRow[];
  returns: ReturnToAnswer[];
}

/** Who can reach this organisation's licences. For the people who manage it. */
export async function accessOverview(db: Db, actor: Actor, customerId: string): Promise<AccessOverview> {
  await requireMembership(db, actor, customerId, MANAGERS);
  const [c] = await db<{ name: string }[]>`SELECT coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${customerId}`;
  const units = await db<AccessOverview['units']>`SELECT id, name FROM organisation_units WHERE customer_id = ${customerId} AND status = 'active' ORDER BY lower(name)`;
  const partners = await db<AccessOverview['partners']>`
    SELECT r.id, r.partner_id, coalesce(c.organisation_name, c.display_name) AS name, r.created_at AS since, r.supplied_access, p.support_email, p.kind, p.status,
      (SELECT count(*)::int FROM entitlements e WHERE e.customer_id = r.customer_id AND e.support_by = r.partner_id AND e.status = 'active') AS supports,
      (SELECT count(*)::int FROM entitlements e WHERE e.customer_id = r.customer_id AND e.supplied_by = r.partner_id) AS licences
    FROM partner_relationships r JOIN partners p ON p.customer_id = r.partner_id JOIN customers c ON c.id = r.partner_id WHERE r.customer_id = ${customerId} AND r.status = 'active' ORDER BY name`;
  const grants = await db<AccessOverview['grants']>`
    SELECT g.id, coalesce(c.organisation_name, c.display_name) AS partner_name, g.status, g.requested_scope, g.requested_level, g.reason, u.email AS asked_by, g.scope, g.level, n.name AS unit_name,
      (SELECT count(*)::int FROM access_grant_licences gl WHERE gl.grant_id = g.id) AS licences, g.expires_at, g.created_at
    FROM access_grants g JOIN customers c ON c.id = g.partner_id JOIN portal_users u ON u.id = g.requested_by LEFT JOIN organisation_units n ON n.id = g.unit_id
    WHERE g.customer_id = ${customerId} AND (g.status = 'requested' OR (g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > now()))) ORDER BY g.created_at`;
  const licences = (await listCustomerEntitlements(db, customerId)).filter((l) => l.status === 'active').map((l) => ({ license_id: l.license_id, label: `${l.product_name} ${l.major_version} ${l.edition_name}`,
    support: l.support_name ?? 'RePass Cloud', renewals: l.renewal_name ?? 'RePass Cloud' }));
  return { customerId, name: c!.name, units: [...units], partners: [...partners], grants: [...grants], licences, history: await handoverHistory(db, actor, customerId), returns: await returnsToAnswer(db, customerId) };
}
