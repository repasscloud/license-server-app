// Organisations a person runs, their regions, and the invitations that connect them to partners.
// An email address identifies a person, never an organisation: matching one links nothing.

import { z } from 'zod';
import type { Config } from '../config.ts';
import { hmac } from '../crypto/hashing.ts';
import { isUniqueViolation, type Sql, type Tx } from '../db/client.ts';
import { isCountryCode } from '../lib/countries.ts';
import { longDate } from '../lib/dates.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { MANAGERS, requireMembership, requirePartner, requirePartnersEnabled } from './access.ts';
import type { Actor } from './actor.ts';
import { audit } from './audit.ts';
import { insertCustomer, normaliseEmail } from './customers.ts';
import { enqueueEmail } from './email.ts';
import { hashIdentifier, newOpaqueToken } from './human-auth.ts';
import { checkRateLimits } from './rate-limit.ts';

const INVITATION_DAYS = 14;
const orgName = z.string().trim().min(1).max(200).refine((s) => !s.includes('@'), 'Enter the organisation name without an email address');

export const OrganisationInput = z.object({
  name: orgName,
  country: z.string().trim().toUpperCase().refine(isCountryCode, 'Choose a valid country'),
  taxId: z.string().trim().max(64).optional().transform((v) => v || null),
}).strict();

/** The signed-in person behind an actor, with a verified address. */
async function verifiedPerson(tx: Tx, actor: Actor): Promise<{ id: string; email: string }> {
  const [u] = actor.type === 'customer' && actor.id ? await tx<{ id: string; email: string }[]>`
    SELECT id, email FROM portal_users WHERE id = ${actor.id} AND status = 'active' AND email_verified_at IS NOT NULL` : [];
  if (!u) throw new AppError('unauthorized', 'Sign in first.');
  return u;
}

export async function createOrganisationIn(tx: Tx, actor: Actor, raw: unknown): Promise<string> {
  const input = OrganisationInput.parse(raw);
  const me = await verifiedPerson(tx, actor);
  // One person at a time, so two requests cannot both become the store's default organisation.
  await tx`SELECT 1 FROM portal_users WHERE id = ${me.id} FOR UPDATE`;
  const had = await tx`SELECT 1 FROM customers WHERE billing_email = ${me.email} AND store_default`;
  return insertCustomer(tx, actor, {
    kind: 'organisation', displayName: input.name, organisationName: input.name, billingEmail: me.email, country: input.country, taxId: input.taxId, marketingConsent: false,
  }, { storeDefault: had.length === 0 });
}

export async function createOrganisation(sql: Sql, actor: Actor, raw: unknown): Promise<{ customerId: string }> {
  return sql.begin(async (tx) => ({ customerId: await createOrganisationIn(tx, actor, raw) }));
}

// ---------------------------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------------------------

export async function createUnit(sql: Sql, actor: Actor, customerId: string, rawName: string): Promise<{ unitId: string }> {
  const name = z.string().trim().min(1).max(100).parse(rawName);
  return sql.begin(async (tx) => {
    await requireMembership(tx, actor, customerId, MANAGERS);
    const unitId = newId('oun');
    try {
      await tx.savepoint((sp) => sp`INSERT INTO organisation_units (id, customer_id, name) VALUES (${unitId}, ${customerId}, ${name})`);
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('You already have a region with that name');
      throw e;
    }
    await audit(tx, actor, { action: 'organisation.unit_created', resourceType: 'customer', resourceId: customerId, detail: { unitId, name } });
    return { unitId };
  });
}

/** Put a licence in a region of the organisation that owns it, or in none. */
export async function setLicenceUnit(sql: Sql, actor: Actor, licenseId: string, unitId: string | null): Promise<void> {
  await sql.begin(async (tx) => {
    const [e] = await tx<{ id: string; customer_id: string; unit_id: string | null }[]>`
      SELECT e.id, e.customer_id, e.unit_id FROM licenses l JOIN entitlements e ON e.id = l.entitlement_id WHERE l.id = ${licenseId} FOR UPDATE OF e`;
    if (!e) throw notFound('Licence');
    await requireMembership(tx, actor, e.customer_id, MANAGERS);
    if (unitId && !(await tx`SELECT 1 FROM organisation_units WHERE id = ${unitId} AND customer_id = ${e.customer_id} AND status = 'active'`).length) throw notFound('Region');
    await tx`UPDATE entitlements SET unit_id = ${unitId} WHERE id = ${e.id}`;
    await audit(tx, actor, { action: 'license.unit_changed', resourceType: 'license', resourceId: licenseId, detail: { from: e.unit_id, to: unitId } });
  });
}

export async function listUnits(db: Sql | Tx, customerId: string) {
  return db<{ id: string; name: string }[]>`SELECT id, name FROM organisation_units WHERE customer_id = ${customerId} AND status = 'active' ORDER BY lower(name)`;
}

// ---------------------------------------------------------------------------------------------
// Invitations from partners
// ---------------------------------------------------------------------------------------------

const invitationHash = (config: Config, token: string) => hmac(config.secret('AUTH_PEPPER'), 'partner-invitation/v1', token);
export const InvitationInput = z.object({ email: z.string().transform(normaliseEmail).pipe(z.email().max(254)), organisationName: orgName }).strict();

/** The answer never says whether the address is already known here. */
export async function inviteCustomer(sql: Sql, config: Config, actor: Actor, partnerId: string, raw: unknown): Promise<{ invitationId: string; expiresAt: Date }> {
  requirePartnersEnabled(config);
  const input = InvitationInput.parse(raw);
  await requirePartner(sql, actor, partnerId, MANAGERS);
  const rl = await checkRateLimits(sql, [{ key: `partner-invite:${partnerId}`, limit: 50, windowSeconds: 86_400 }, { key: `partner-invite:${partnerId}:${await hashIdentifier(config, 'email', input.email)}`, limit: 5, windowSeconds: 86_400 }]);
  if (!rl.allowed) throw new AppError('rate_limited', 'You have sent too many invitations today. Try again tomorrow.');
  return sql.begin(async (tx) => {
    // Locks the partner, so a suspension or a second invitation cannot slip in between.
    await tx`SELECT 1 FROM partners WHERE customer_id = ${partnerId} FOR UPDATE`;
    const partner = await requirePartner(tx, actor, partnerId, MANAGERS);
    await tx`UPDATE partner_invitations SET status = 'cancelled', decided_at = now(), decided_by = ${actor.id} WHERE partner_id = ${partnerId} AND email = ${input.email} AND status = 'pending'`;
    const invitationId = newId('piv');
    const token = newOpaqueToken();
    const expiresAt = new Date(Date.now() + INVITATION_DAYS * 86_400_000);
    await tx`INSERT INTO partner_invitations (id, partner_id, email, organisation_name, token_hash, expires_at, invited_by)
             VALUES (${invitationId}, ${partnerId}, ${input.email}, ${input.organisationName}, ${await invitationHash(config, token)}, ${expiresAt}, ${actor.id})`;
    const url = new URL('/portal/invitations', config.publicBaseUrl);
    url.searchParams.set('token', token);
    await enqueueEmail(tx, config, { businessKey: `partner_invitation:${invitationId}`, templateKey: 'partner_invitation', to: input.email,
      vars: { partnerName: partner.name, organisationName: input.organisationName, inviteUrl: url.href, expiresAt: longDate(expiresAt) } });
    await audit(tx, actor, { action: 'partner.customer_invited', resourceType: 'partner', resourceId: partnerId, detail: { invitationId } });
    return { invitationId, expiresAt };
  });
}

interface Invitation { id: string; partner_id: string; email: string; organisation_name: string; expires_at: Date; partner_name: string }

/** A usable invitation, by link token or ID. Either way it opens only for the address it was sent to. */
async function openInvitation(tx: Tx, config: Config, actor: Actor, ref: string): Promise<Invitation> {
  requirePartnersEnabled(config);
  const me = await verifiedPerson(tx, actor);
  const byId = ref.startsWith('piv_');
  const [i] = byId || /^[A-Za-z0-9_-]{43}$/.test(ref) ? await tx<Invitation[]>`
    SELECT i.id, i.partner_id, i.email, i.organisation_name, i.expires_at, coalesce(c.organisation_name, c.display_name) AS partner_name
    FROM partner_invitations i JOIN partners p ON p.customer_id = i.partner_id JOIN customers c ON c.id = i.partner_id
    WHERE ${byId ? tx`i.id = ${ref} AND i.email = ${me.email}` : tx`i.token_hash = ${await invitationHash(config, ref)}`} AND i.status = 'pending' AND i.expires_at > now() AND p.status = 'approved' AND c.status = 'active'
    FOR UPDATE OF i, p` : [];
  if (!i) throw new AppError('not_found', 'This invitation is no longer valid. Ask the partner to send a new one.');
  if (i.email !== me.email) throw new AppError('forbidden', 'This invitation was sent to another address. Sign in with that address to use it.');
  return i;
}

export async function viewInvitation(sql: Sql, config: Config, actor: Actor, token: string) {
  return sql.begin(async (tx) => {
    const i = await openInvitation(tx, config, actor, token);
    const organisations = await tx<{ customerId: string; name: string }[]>`
      SELECT c.id AS "customerId", coalesce(c.organisation_name, c.display_name) AS name FROM customer_members m JOIN customers c ON c.id = m.customer_id
      WHERE m.portal_user_id = ${actor.id} AND m.role IN ('owner', 'admin') AND c.status = 'active' AND c.kind = 'organisation' AND c.id <> ${i.partner_id} ORDER BY c.created_at`;
    return { partnerName: i.partner_name, organisationName: i.organisation_name, expiresAt: i.expires_at, organisations: [...organisations] };
  });
}

/** Open invitations sent to the signed-in person's verified address. Listing one links nothing. */
export async function myInvitations(db: Sql, config: Config, actor: Actor) {
  if (!config.partnersEnabled || actor.type !== 'customer') return [];
  return [...await db<{ id: string; partnerId: string; partnerName: string; organisationName: string; expiresAt: Date }[]>`
    SELECT i.id, i.partner_id AS "partnerId", coalesce(c.organisation_name, c.display_name) AS "partnerName", i.organisation_name AS "organisationName", i.expires_at AS "expiresAt"
    FROM partner_invitations i JOIN portal_users u ON u.email = i.email AND u.id = ${actor.id} AND u.status = 'active' AND u.email_verified_at IS NOT NULL
    JOIN partners p ON p.customer_id = i.partner_id AND p.status = 'approved' JOIN customers c ON c.id = i.partner_id AND c.status = 'active'
    WHERE i.status = 'pending' AND i.expires_at > now() ORDER BY i.created_at DESC`];
}

/** Organisations this person may decide for. */
export async function managedOrganisations(db: Sql, actor: Actor) {
  return [...await db<{ customerId: string; name: string }[]>`
    SELECT c.id AS "customerId", coalesce(c.organisation_name, c.display_name) AS name FROM customer_members m JOIN customers c ON c.id = m.customer_id
    WHERE m.portal_user_id = ${actor.id} AND m.role IN ('owner', 'admin') AND c.status = 'active' AND c.kind = 'organisation' ORDER BY c.created_at`];
}

/** Accept for an organisation the person manages, or for one created now. */
export async function acceptInvitation(sql: Sql, config: Config, actor: Actor, ref: string, choice: { customerId: string } | { create: unknown }): Promise<{ customerId: string; relationshipId: string }> {
  return sql.begin(async (tx) => {
    const i = await openInvitation(tx, config, actor, ref);
    let customerId: string;
    if ('customerId' in choice) {
      customerId = choice.customerId;
      await requireMembership(tx, actor, customerId, MANAGERS);
      const [c] = await tx<{ kind: string; name: string }[]>`SELECT kind, coalesce(organisation_name, display_name) AS name FROM customers WHERE id = ${customerId} FOR UPDATE`;
      if (c!.kind !== 'organisation' || customerId === i.partner_id) throw notFound('Organisation');
    } else customerId = await createOrganisationIn(tx, actor, choice.create);
    const relationshipId = newId('prl');
    await tx`INSERT INTO partner_relationships (id, partner_id, customer_id, accepted_by) VALUES (${relationshipId}, ${i.partner_id}, ${customerId}, ${actor.id})
             ON CONFLICT (partner_id, customer_id) WHERE status = 'active' DO NOTHING`;
    const [rel] = await tx<{ id: string }[]>`SELECT id FROM partner_relationships WHERE partner_id = ${i.partner_id} AND customer_id = ${customerId} AND status = 'active'`;
    await tx`UPDATE partner_invitations SET status = 'accepted', accepted_customer_id = ${customerId}, decided_by = ${actor.id}, decided_at = now() WHERE id = ${i.id}`;
    await audit(tx, actor, { action: 'partner.invitation_accepted', resourceType: 'customer', resourceId: customerId, detail: { invitationId: i.id, partnerId: i.partner_id, relationshipId: rel!.id } });
    const [n] = await tx<{ name: string; partner_email: string }[]>`
      SELECT coalesce(c.organisation_name, c.display_name) AS name, (SELECT billing_email FROM customers WHERE id = ${i.partner_id}) AS partner_email FROM customers c WHERE c.id = ${customerId}`;
    await enqueueEmail(tx, config, { businessKey: `partner_accepted:${i.id}`, templateKey: 'partner_invitation_accepted', to: n!.partner_email, vars: { organisationName: n!.name } });
    return { customerId, relationshipId: rel!.id };
  });
}

export async function declineInvitation(sql: Sql, config: Config, actor: Actor, ref: string): Promise<void> {
  await sql.begin(async (tx) => {
    const i = await openInvitation(tx, config, actor, ref);
    await tx`UPDATE partner_invitations SET status = 'declined', decided_by = ${actor.id}, decided_at = now() WHERE id = ${i.id}`;
    await audit(tx, actor, { action: 'partner.invitation_declined', resourceType: 'partner', resourceId: i.partner_id, detail: { invitationId: i.id } });
  });
}

export async function cancelInvitation(sql: Sql, actor: Actor, partnerId: string, invitationId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await requireMembership(tx, actor, partnerId, MANAGERS);
    const r = await tx`UPDATE partner_invitations SET status = 'cancelled', decided_by = ${actor.id}, decided_at = now() WHERE id = ${invitationId} AND partner_id = ${partnerId} AND status = 'pending' RETURNING id`;
    if (!r.length) throw notFound('Invitation');
    await audit(tx, actor, { action: 'partner.invitation_cancelled', resourceType: 'partner', resourceId: partnerId, detail: { invitationId } });
  });
}
