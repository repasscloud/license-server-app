// Who may act for an organisation. Portal routes and the services behind them ask here, so a
// check can never exist only in the page. Anything not allowed is reported as not found.

import type { Config } from '../config.ts';
import type { Db } from '../db/client.ts';
import { AppError, notFound } from '../lib/errors.ts';
import type { Actor } from './actor.ts';

export type Role = 'owner' | 'admin' | 'billing' | 'member';
export const MANAGERS: readonly Role[] = ['owner', 'admin'];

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

/** As requireMembership, for an organisation that is an approved partner. */
export async function requirePartner(db: Db, actor: Actor, partnerId: string, roles: readonly Role[]): Promise<{ kind: 'referral' | 'sales' | 'reseller'; name: string }> {
  await requireMembership(db, actor, partnerId, roles);
  const [p] = await db<{ kind: 'referral' | 'sales' | 'reseller'; status: string; name: string }[]>`
    SELECT p.kind, p.status, coalesce(c.organisation_name, c.display_name) AS name FROM partners p JOIN customers c ON c.id = p.customer_id WHERE p.customer_id = ${partnerId}`;
  if (!p) throw notFound('Partner');
  if (p.status !== 'approved') throw new AppError('forbidden', 'Your partner account is not active.');
  return p;
}
