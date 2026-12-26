// Shared set-up for the partner tests: people, organisations and approved partners.
import type { Config, Env } from '../../src/config.ts';
import { base32Decode, currentStep, totpAt } from '../../src/auth/totp.ts';
import { decodeUtf8 } from '../../src/lib/encoding.ts';
import { appDataAad, openCompact } from '../../src/crypto/aead.ts';
import { toBytes, type Sql } from '../../src/db/client.ts';
import { newId } from '../../src/lib/ids.ts';
import type { Actor } from '../../src/services/actor.ts';
import { ensurePortalUser } from '../../src/services/customers.ts';
import * as catalogue from '../../src/services/catalogue.ts';
import { makeOffer } from './fixtures.ts';
import { Client } from './http.ts';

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
  await sql`UPDATE partner_agreements SET status = 'published', published_at = now() WHERE kind = ${kind} AND status = 'draft' AND version = 1`;
  await sql`INSERT INTO partner_agreement_acceptances (partner_id, agreement_id, accepted_by, accepted_email, accepted_name) VALUES (${id}, current_partner_agreement(${kind}), ${owner.id}, ${owner.label}, 'Test Owner')`;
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
    await tx`UPDATE entitlements SET supplied_by = ${partnerId}, support_by = ${partnerId}, renewal_by = ${partnerId} WHERE id = (SELECT entitlement_id FROM licenses WHERE id = ${licenseId})`;
    await tx`ALTER TABLE entitlements ENABLE TRIGGER entitlements_supplier_immutable`;
  });
}
/** Sign in to the portal through the emailed link. Use MAIL_TRANSPORT=disabled: a sent email no longer keeps its contents. `mfa` marks the session as confirmed with an authenticator. */
export async function signIn(env: Env, sql: Sql, config: Config, email: string, opts: { mfa?: boolean; next?: string } = {}): Promise<{ c: Client; to: string | null }> {
  const c = new Client(env);
  const login = `/portal/login${opts.next ? `?next=${encodeURIComponent(opts.next)}` : ''}`;
  const html = await (await c.request(login)).text();
  // Submit the form as a browser would: to the address it names.
  await c.request(/action="([^"]+)"/.exec(html)![1]!.replaceAll('&amp;', '&'), { method: 'POST', form: { _csrf: /name="_csrf" value="([^"]*)"/.exec(html)![1]!, email } });
  const link = new URL((await lastEmail(sql, config, 'customer_login'))!.vars.loginUrl!);
  const res = await c.request('/portal/auth/verify', { method: 'POST', form: { _csrf: await c.csrfFrom(link.pathname + link.search), token: link.searchParams.get('token')! } });
  if (opts.mfa) await sql`UPDATE auth_sessions SET mfa_at = now() WHERE realm = 'customer' AND subject_id = (SELECT id FROM portal_users WHERE email = ${email}) AND revoked_at IS NULL`;
  return { c, to: res.headers.get('location') };
}
/** Post a portal form from the page it is on. Returns where it went. */
export async function submit(c: Client, from: string, action: string, form: Record<string, string> = {}): Promise<string> {
  const res = await c.request(action, { method: 'POST', headers: { referer: `${c.base}${from}` }, form: { _csrf: await c.csrfFrom(from), ...form } });
  return decodeURIComponent(res.headers.get('location') ?? `status ${res.status}`);
}
/** An active offer priced the same in every store currency, plus 10% GST in Australian dollars. */
export async function pricedOffer(sql: Sql, actor: Actor, sku: string, components: Record<string, unknown>[], amount: number, extra: Record<string, unknown> = {}, gst: number | null = 10): Promise<string> {
  const { id } = await makeOffer(sql, actor, sku, components, extra) as unknown as { id: string };
  await catalogue.createPriceSet(sql, actor, id, { recurringInterval: extra.billing === 'recurring' ? 'year' : null,
    prices: catalogue.STORE_CURRENCIES.map((currency) => ({ currency, unitAmount: amount, ...(currency === 'aud' && gst ? { taxRatePercent: gst, taxLabel: 'GST' } : {}) })) });
  await catalogue.setOfferStatus(sql, actor, id, 'active', false);
  return id;
}
/** The customer accepted this partner. */
export async function relate(sql: Sql, partnerId: string, customerId: string): Promise<void> {
  await sql`INSERT INTO partner_relationships (id, partner_id, customer_id) VALUES (${newId('prl')}, ${partnerId}, ${customerId})`;
}
/** Staff signed in to the admin pages, with a code just entered. */
export async function signInStaff(env: Env, sql: Sql, config: Config): Promise<Client> {
  const id = newId('adm'), email = `${id.toLowerCase()}@example.test`; // each call enrols its own authenticator
  await sql`INSERT INTO admin_users (id, email, display_name) VALUES (${id}, ${email}, 'Root')`;
  await sql`INSERT INTO admin_user_roles (admin_user_id, role_id) VALUES (${id}, 'superadmin')`;
  const c = new Client(env);
  await c.request('/admin/login', { method: 'POST', form: { _csrf: await c.csrfFrom('/admin/login'), email } });
  const link = new URL((await lastEmail(sql, config, 'admin_login'))!.vars.loginUrl!);
  await c.request('/admin/auth/verify', { method: 'POST', form: { _csrf: await c.csrfFrom(link.pathname + link.search), token: link.searchParams.get('token')! } });
  const secret = /Setup key: <code class="secret">([A-Z2-7]+)<\/code>/.exec(await (await c.request('/admin/mfa')).text())![1]!;
  await c.request('/admin/mfa', { method: 'POST', form: { _csrf: await c.csrfFrom('/admin/mfa'), code: await totpAt(base32Decode(secret), currentStep()) } });
  return c;
}
