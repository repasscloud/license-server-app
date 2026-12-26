// Shared set-up for the partner tests: people, organisations and approved partners.
import type { Config } from '../../src/config.ts';
import { decodeUtf8 } from '../../src/lib/encoding.ts';
import { appDataAad, openCompact } from '../../src/crypto/aead.ts';
import { toBytes, type Sql } from '../../src/db/client.ts';
import { newId } from '../../src/lib/ids.ts';
import type { Actor } from '../../src/services/actor.ts';
import { ensurePortalUser } from '../../src/services/customers.ts';

/** A signed-in person whose address is verified. */
export async function person(sql: Sql, email: string, mfa = true): Promise<Actor> {
  const id = await ensurePortalUser(sql, email);
  await sql`UPDATE portal_users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = ${id}`;
  return { type: 'customer', id, label: email, mfaAt: mfa ? new Date() : null };
}

/** An organisation, made directly so that it never depends on the service under test. */
export async function organisation(sql: Sql, name: string, owner: Actor, opts: { country?: string } = {}): Promise<string> {
  const id = newId('cus');
  const taken = await sql`SELECT 1 FROM customers WHERE billing_email = ${owner.label} AND store_default`;
  await sql`INSERT INTO customers (id, kind, display_name, organisation_name, billing_email, country, store_default)
            VALUES (${id}, 'organisation', ${name}, ${name}, ${owner.label}, ${opts.country ?? 'AU'}, ${!taken.length})`;
  await sql`INSERT INTO customer_members (customer_id, portal_user_id, role) VALUES (${id}, ${owner.id}, 'owner')`;
  return id;
}

export async function approvedPartner(sql: Sql, name: string, owner: Actor, kind: 'referral' | 'sales' | 'reseller' = 'reseller'): Promise<string> {
  const id = await organisation(sql, name, owner);
  await sql`INSERT INTO partners (customer_id, kind, status) VALUES (${id}, ${kind}, 'approved')`;
  return id;
}

/** The variables of the newest queued email for a template, as the recipient would see them. */
export async function lastEmail(sql: Sql, config: Config, template: string): Promise<{ to: string; vars: Record<string, string> } | null> {
  const [r] = await sql<{ id: string; payload_ciphertext: Uint8Array; payload_key_version: number }[]>`
    SELECT id, payload_ciphertext, payload_key_version FROM email_outbox WHERE template_key = ${template} AND payload_ciphertext IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`;
  if (!r) return null;
  return JSON.parse(decodeUtf8(await openCompact(config.appDataKeys, toBytes(r.payload_ciphertext), r.payload_key_version, appDataAad('email-outbox', r.id))));
}
export const tokenIn = (url: string) => new URL(url).searchParams.get('token')!;
/** Mark a licence as supplied by a partner. Only an insert can do this in real use, so the guard is lifted briefly. */
export async function supply(sql: Sql, licenseId: string, partnerId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`ALTER TABLE entitlements DISABLE TRIGGER entitlements_supplier_immutable`;
    await tx`UPDATE entitlements SET supplied_by = ${partnerId} WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${licenseId})`;
    await tx`ALTER TABLE entitlements ENABLE TRIGGER entitlements_supplier_immutable`;
  });
}
