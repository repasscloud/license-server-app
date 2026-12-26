// Who may act for an organisation. Portal routes and the services behind them ask here, so a
// check can never exist only in the page. Anything not allowed is reported as not found.

import type { Config } from '../config.ts';
import type { Db } from '../db/client.ts';
import { AppError, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from './actor.ts';

export type Role = 'owner' | 'admin' | 'billing' | 'member';
export type PartnerKind = 'referral' | 'sales' | 'reseller';
export const KIND_TEXT: Record<PartnerKind, string> = { referral: 'Referral Partner', sales: 'Authorised Sales Partner', reseller: 'Authorised Reseller' };
export const MANAGERS: readonly Role[] = ['owner', 'admin'];
export const BILLING: readonly Role[] = ['owner', 'admin', 'billing'];

/** What someone wants to do with a licence, and the partner level it needs. */
const NEEDS = { view: 1, download: 2, release: 2, keys: 3 } as const;
export type LicenceUse = keyof typeof NEEDS;
const CUSTOMER_ROLES: Record<LicenceUse, readonly Role[]> = { view: ['owner', 'admin', 'billing', 'member'], download: ['owner', 'admin', 'billing', 'member'], release: MANAGERS, keys: MANAGERS };
/** The most each partner role can use of what its organisation may do. */
const PARTNER_CAP: Record<Role, number> = { owner: 3, admin: 3, member: 2, billing: 1 };
export const partnerCap = (role: Role) => PARTNER_CAP[role];
const FRESH_MFA_MS = 15 * 60_000;

/** Partner features are off in production until they are launched (ADR-0007). */
export function requirePartnersEnabled(config: Config): void {
  if (!config.partnersEnabled) throw new AppError('precondition_failed', 'The partner programme is not available yet.');
}

/** The person's role in an active organisation, or "not found". */
export async function requireMembership(db: Db, actor: Actor, customerId: string, roles: readonly Role[]): Promise<Role> {
  const [m] = actor.type === 'customer' && actor.id ? await db<{ role: Role }[]>`
    SELECT m.role FROM customer_members m JOIN customers c ON c.id = m.customer_id JOIN portal_users u ON u.id = m.portal_user_id
    WHERE m.customer_id = ${customerId} AND m.portal_user_id = ${actor.id} AND c.status = 'active' AND u.status = 'active'` : [];
  if (!m || !roles.includes(m.role)) throw notFound('Organisation');
  return m.role;
}

/** As requireMembership, for an approved partner that accepted the current agreement. */
export async function requirePartner(db: Db, actor: Actor, partnerId: string, roles: readonly Role[]): Promise<{ kind: PartnerKind; name: string }> {
  await requireMembership(db, actor, partnerId, roles);
  const [p] = await db<{ kind: PartnerKind; status: string; name: string; accepted: boolean }[]>`
    SELECT p.kind, p.status, coalesce(c.organisation_name, c.display_name) AS name,
      EXISTS (SELECT 1 FROM partner_agreement_acceptances x WHERE x.partner_id = p.customer_id AND x.agreement_id = current_partner_agreement(p.kind)) AS accepted
    FROM partners p JOIN customers c ON c.id = p.customer_id WHERE p.customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  if (p.status !== 'approved') throw new AppError('forbidden', 'Your partner account is not active.');
  if (!p.accepted) throw new AppError('forbidden', 'Accept the current partner agreement first.');
  return p;
}

/** Approving access needs a code entered in the last 15 minutes, so a stolen session is not enough. */
export function requireFreshMfa(actor: Actor, now = Date.now()): void {
  if (!actor.mfaAt || now - actor.mfaAt.getTime() > FRESH_MFA_MS) throw forbidden('Confirm it is you with your authenticator code first.');
}

export interface LicenceAccess {
  customerId: string;
  level: number;
  /** Set when the person acts for a partner rather than for the customer itself. */
  partner: { id: string; name: string } | null;
}

/** May this person use this licence, as its customer or for a partner the customer allows? */
export async function licenceAccess(db: Db, actor: Actor, licenseId: string, use: LicenceUse): Promise<LicenceAccess> {
  if (actor.type !== 'customer' || !actor.id) throw notFound('Licence');
  const [own] = await db<{ customer_id: string; role: Role }[]>`
    SELECT e.customer_id, m.role FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id JOIN customers c ON c.id = e.customer_id AND c.status = 'active'
    JOIN customer_members m ON m.customer_id = e.customer_id AND m.portal_user_id = ${actor.id} JOIN portal_users u ON u.id = m.portal_user_id AND u.status = 'active'
    WHERE l.id = ${licenseId}`;
  if (own && CUSTOMER_ROLES[use].includes(own.role)) return { customerId: own.customer_id, level: MANAGERS.includes(own.role) ? 3 : 2, partner: null };
  // Working for a partner always needs the authenticator, and stops the moment the programme is switched off.
  if (actor.mfaAt && !actor.partnersOff) {
    const rows = await db<{ partner_id: string; customer_id: string; level: number; role: Role; name: string }[]>`
      SELECT a.partner_id, a.customer_id, a.level, m.role, coalesce(c.organisation_name, c.display_name) AS name FROM partner_licence_access a
      JOIN customer_members m ON m.customer_id = a.partner_id AND m.portal_user_id = ${actor.id} JOIN portal_users u ON u.id = m.portal_user_id AND u.status = 'active'
      JOIN customers c ON c.id = a.partner_id WHERE a.license_id = ${licenseId}`;
    const best = rows.map((r) => ({ ...r, level: Math.min(r.level, PARTNER_CAP[r.role]) })).sort((x, y) => y.level - x.level)[0];
    if (best && best.level >= NEEDS[use]) return { customerId: best.customer_id, level: best.level, partner: { id: best.partner_id, name: best.name } };
  }
  throw notFound('Licence');
}

/** For services used by staff and by people: people are checked here, staff by permission. */
export async function licenceAccessFor(db: Db, actor: Actor, licenseId: string, use: LicenceUse): Promise<LicenceAccess | null> {
  return actor.type === 'customer' ? licenceAccess(db, actor, licenseId, use) : null;
}
/** Audit detail naming the partner someone acted for. */
export const actingFor = (a: LicenceAccess | null): { partnerId?: string } => (a?.partner ? { partnerId: a.partner.id } : {});
