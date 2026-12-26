/** @jsxImportSource hono/jsx */
// The signed-in customer's licences, invoices and people.

import { editionLabel } from '../lib/editions.ts';
import { longDate } from '../lib/dates.ts';
import type { listCustomerEntitlements } from '../services/customers.ts';
import { Fact, Facts, Id } from './console.tsx';
import { Badge, Csrf } from './layout.tsx';

export type PortalLicence = Awaited<ReturnType<typeof listCustomerEntitlements>>[number];
export interface PortalDevice { id: string; license_id: string; device_id: string; activated_at: Date; last_validated_at: Date | null }

export const ROLE_TEXT: Record<string, string> = {
  owner: 'You own this account.', admin: 'You can manage licences, billing and people.', billing: 'You can manage billing and download licences.', member: 'You can download licences.',
};
export const ROLE_LABEL: Record<string, string> = { owner: 'Owner', admin: 'Administrator', billing: 'Billing', member: 'Member' };

const ended = (e: PortalLicence) => !!e.expires_at && new Date(e.expires_at) < new Date();

function validity(e: PortalLicence): string {
  if (!e.expires_at) return `Perpetual, for every ${e.major_version}.x release`;
  return `${ended(e) ? 'Ended' : e.term_type === 'subscription' ? 'Paid until' : 'Until'} ${longDate(e.expires_at)}`;
}
function allows(e: PortalLicence): string {
  if (e.activation_model === 'device_seats') return `${e.seats} ${e.seats === 1 ? 'device' : 'devices'} (${e.active_activations} in use)`;
  if (e.concurrent_users === 'unlimited') return 'Unlimited users on your server';
  if (e.concurrent_users) return `Up to ${e.concurrent_users} ${e.concurrent_users === 1 ? 'person' : 'people'} signed in at once`;
  return 'As many computers as your licence terms allow';
}

/** What it is, whether it works and the one thing most people came for: the file. */
export const LicenceCard = ({ e, devices, transfer, can, csrf, supportEmail, supplier, care, units }: {
  e: PortalLicence; devices: PortalDevice[]; transfer?: { remaining: number; allowance: number } | undefined; can: { download: boolean; release: boolean; keys: boolean }; csrf: string; supportEmail: string;
  supplier?: string | undefined; care?: { support: string; email?: string; renewals: string } | undefined; units?: ReadonlyArray<{ id: string; name: string }> | undefined;
}) => {
  const server = e.activation_model === 'concurrent_users';
  const active = e.status === 'active';
  const P = ({ path, label }: { path: string; label: string }) => <form class="inline" method="post" action={path}><Csrf token={csrf} /><button class="secondary" type="submit">{label}</button></form>;
  return (
    <article class="licence" aria-labelledby={`l-${e.license_id}`}>
      <div class="page-head">
        <h3 id={`l-${e.license_id}`}>{e.product_name} {e.major_version} {editionLabel(e.edition_name)} <Badge v={active && ended(e) ? 'expired' : e.status} /></h3>
        {active && can.download ? <a class="button" href={`/portal/licenses/${e.license_id}/file`}>Download licence file</a> : null}
      </div>
      <Facts>
        <Fact label="Allows">{allows(e)}</Fact>
        <Fact label="Valid">{validity(e)}</Fact>
        {e.organisation_name ? <Fact label="Licensed to">{e.organisation_name}</Fact> : null}
        {supplier ? <Fact label="Supplied by">{supplier}</Fact> : null}
        {care ? <><Fact label="Help from">{care.support}{care.email ? <>, <a href={`mailto:${care.email}`}>{care.email}</a></> : null}</Fact>{e.term_type === 'perpetual' ? null : <Fact label="Renewals with">{care.renewals}</Fact>}</> : null}
        {e.unit_name && !units?.length ? <Fact label="Region">{e.unit_name}</Fact> : null}
        <Fact label="Licence"><Id v={e.license_id} label="licence ID" /></Fact>
      </Facts>
      {units?.length ? <form class="inline" method="post" action={`/portal/licenses/${e.license_id}/unit`}><Csrf token={csrf} /><label for={`u-${e.license_id}`}>Region</label>
        <select id={`u-${e.license_id}`} name="unitId"><option value="">None</option>{units.map((u) => <option value={u.id} selected={u.id === e.unit_id}>{u.name}</option>)}</select><button class="secondary" type="submit">Save</button></form> : null}
      {!active ? (e.replaced_by_license_id ? <p>Replaced by licence <code>{e.replaced_by_license_id}</code>. Download that one and install it instead.</p>
        : <p>This licence was revoked. <a href={`mailto:${supportEmail}?subject=${encodeURIComponent('Licence ' + e.license_id)}`}>Contact support</a> if you think this is a mistake.</p>)
        : ended(e) ? <p>This licence has ended. <a href="/store">See current editions</a> to carry on.</p> : null}
      {active && server ? (
        <details open><summary>Install on your server</summary>
          <p class="install-steps">{e.install_instructions || 'Copy the downloaded file to your server and follow the product documentation.'}</p>
          <p class="muted">The licence works offline and has no activation key. When your licence changes, download the file again and replace the old one. Your server enforces the user limit; this site does not know who is signed in.</p>
        </details>) : null}
      {e.activation_model === 'device_seats' && active ? (
        <details open={devices.length > 0}><summary>Devices ({devices.length} of {e.seats})</summary>
          {devices.length ? <div class="table-wrap"><table><thead><tr><th>Device</th><th>Activated</th><th>Last seen</th><th></th></tr></thead><tbody>
            {devices.map((d) => <tr><td>…{d.device_id.slice(-8)}</td><td class="nowrap">{longDate(d.activated_at)}</td><td class="nowrap">{d.last_validated_at ? longDate(d.last_validated_at) : 'Not yet'}</td>
              <td>{can.release ? <P path={`/portal/activations/${d.id}/release`} label="Release device" /> : null}</td></tr>)}
          </tbody></table></div> : <p>No devices yet. Enter your activation key in the app to activate one.</p>}
          <p class="muted">Releasing a device frees its place at once. If that device is offline, it stops working when it next connects. A device that has used this licence before can use a freed place again at any time. A new device counts as a transfer{transfer ? `: ${transfer.remaining} of ${transfer.allowance} left in the last 12 months` : ''}. Need more? <a href={`mailto:${supportEmail}?subject=${encodeURIComponent('Transfer request ' + e.license_id)}`}>Email support</a>.</p>
        </details>) : null}
      {can.keys && active && !server ? (
        <details><summary>Activation key</summary><p>Current key ends …{e.key_hint ?? '—'}. A new key stops the old one from working; activated devices keep working.</p>
          {e.key_revealable ? <P path={`/portal/licenses/${e.license_id}/reveal-key`} label="Reveal activation key (once)" /> : null}<P path={`/portal/licenses/${e.license_id}/rotate-key`} label="Rotate activation key" /></details>) : null}
    </article>
  );
};

/** Paid, or being paid, with no licence yet. Says so before the buyer thinks of ordering again. */
export const PendingOrders = ({ orders, supportEmail }: { orders: ReadonlyArray<{ id: string; offer_name: string; status: string; created_at: Date }>; supportEmail: string }) => orders.length ? (
  <section class="card" aria-labelledby="pending"><h2 id="pending">Orders on their way</h2>
    {orders.map((o) => <div><p><strong>{o.offer_name}</strong>, ordered {longDate(o.created_at)}. {o.status === 'awaiting_payment' ? 'Your bank has not confirmed the payment yet. The licence appears here once it does.' : 'We are checking this order and will email you. You do not need to order again.'}</p>
      <p class="muted">Reference <Id v={o.id} label="order reference" /> · <a href={`mailto:${supportEmail}?subject=${encodeURIComponent('Order ' + o.id)}`}>Contact support</a></p></div>)}
  </section>) : null;

export const Invoices = ({ rows }: { rows: ReadonlyArray<{ id: string; label: string; total: string; issued_at: Date; kind: string }> }) => rows.length ? (
  <details class="card"><summary>Invoices ({rows.length})</summary>
    <div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Date</th><th>Total</th><th>Type</th></tr></thead><tbody>
      {rows.map((i) => <tr><td><a href={`/portal/invoices/${i.id}.pdf`}>{i.label}</a></td><td class="nowrap">{longDate(i.issued_at)}</td><td class="nowrap">{i.total}</td><td>{i.kind === 'refund' ? 'Refund' : 'Paid'}</td></tr>)}
    </tbody></table></div></details>) : null;

export const People = ({ customerId, members, me, csrf }: { customerId: string; members: ReadonlyArray<{ portal_user_id: string; email: string; role: string }>; me: string | null; csrf: string }) => (
  <details class="card"><summary>People with access ({members.length})</summary>
    <ul class="people">{members.map((u) => <li><span>{u.email}</span><span class="muted">{ROLE_LABEL[u.role] ?? u.role}</span>{u.portal_user_id !== me && u.role !== 'owner'
      ? <form method="post" action={`/portal/customers/${customerId}/members/${u.portal_user_id}/remove`}><Csrf token={csrf} /><button class="secondary" type="submit" aria-label={`Remove ${u.email}`}>Remove</button></form> : null}</li>)}</ul>
    <form method="post" action={`/portal/customers/${customerId}/members`}><Csrf token={csrf} />
      <div class="row"><div><label for={`em-${customerId}`}>Email address</label><input id={`em-${customerId}`} name="email" type="email" required /></div>
        <div><label for={`ro-${customerId}`}>They can</label><select id={`ro-${customerId}`} name="role"><option value="member">Download licences</option><option value="billing">Download licences and manage billing</option><option value="admin">Manage everything</option></select></div></div>
      <button type="submit">Give access</button></form>
  </details>);

export const PrivacyNote = ({ licences, supportEmail }: { licences: PortalLicence[]; supportEmail: string }) => {
  const server = licences.some((e) => e.activation_model === 'concurrent_users');
  const device = licences.some((e) => e.activation_model !== 'concurrent_users');
  return <section class="card"><h2>Help and privacy</h2>
    <p>Email <a href={`mailto:${supportEmail}`}>{supportEmail}</a> and quote the licence ID or order reference.</p>
    <p class="muted">Licence files are signed, not encrypted, and contain no email address.{server ? ' A server licence never contacts us: changes reach your server only when you install a new file.' : ''}{device ? ' A device that stays offline is not switched off remotely; changes reach it when it next connects.' : ''}</p></section>;
};

/** Enter a code, or set up the app first. The key is shown as text because the page may not run other scripts. */
export const AuthenticatorForm = ({ csrf, next, setup, supportEmail }: { csrf: string; next: string; setup: { otpauthUri: string; secretBase32: string } | null; supportEmail: string }) => (
  <div class="card"><h1>{setup ? 'Set up an authenticator app' : 'Enter your authenticator code'}</h1>
    {setup ? <><p>An authenticator app makes a new 6-digit code every 30 seconds. You need one to work for a partner or to approve a partner's access. Once set up, you will be asked for a code each time you sign in.</p>
      <ol><li>Open an authenticator app on your phone.</li><li><a href={setup.otpauthUri}>Add this account</a> if the app is on this device, or type this key into it:<br /><code class="secret" data-secret={setup.secretBase32}>{setup.secretBase32.replace(/(.{4})(?=.)/g, '$1 ')}</code></li><li>Enter the code it shows.</li></ol></> : null}
    <form method="post" action={`/portal/mfa${next === '/portal' ? '' : `?next=${encodeURIComponent(next)}`}`}><Csrf token={csrf} />
      <label for="code">6-digit code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required />
      <button type="submit">{setup ? 'Finish' : 'Continue'}</button></form>
    {setup ? null : <p class="muted">Lost your phone? <a href={`mailto:${supportEmail}?subject=Lost%20authenticator`}>Contact support</a> to reset it.</p>}
  </div>);
