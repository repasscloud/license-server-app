/** @jsxImportSource hono/jsx */
// Partner workspace, and the customer's page for deciding what partners may do.

import { COUNTRIES } from '../lib/countries.ts';
import { longDate } from '../lib/dates.ts';
import type { myInvitations } from '../services/organisations.ts';
import type { AccessOverview, partnerCustomer, partnerCustomers } from '../services/workspaces.ts';
import { Csrf } from './layout.tsx';
import { LicenceCard, type PortalDevice } from './portal.tsx';

const LEVELS = [['view', 'See licence details'], ['support', 'Also download files and release devices'], ['manage', 'Also see and change activation keys']] as const;
const LEVEL_TEXT: Record<string, string> = { view: 'can see licence details', support: 'can download files and release devices', manage: 'can manage licences, including activation keys' };
const ASK_SCOPE: Record<string, string> = { organisation: 'every licence', unit: 'one region', licence: 'chosen licences' };
export const KIND_TEXT: Record<string, string> = { referral: 'Referral Partner', sales: 'Authorised Sales Partner', reseller: 'Authorised Reseller' };

const Levels = ({ id, name, value, none, label }: { id: string; name: string; value?: string; none?: boolean; label?: string }) => (
  <select id={id} name={name} aria-label={label}>{none ? <option value="none" selected={value === 'none'}>Nothing</option> : null}{LEVELS.map(([v, t]) => <option value={v} selected={v === value}>{t}</option>)}</select>);
const Post = ({ action, csrf, label, danger }: { action: string; csrf: string; label: string; danger?: boolean }) => (
  <form class="inline" method="post" action={action}><Csrf token={csrf} /><button class={danger ? 'danger' : 'secondary'} type="submit">{label}</button></form>);

type Lists = Awaited<ReturnType<typeof partnerCustomers>>;
export const PartnerHome = ({ w, customers, invitations, csrf }: { w: { id: string; name: string; kind: string; role: string } ; csrf: string } & Lists) => {
  const manage = w.role === 'owner' || w.role === 'admin';
  return <>
    <div class="page-head"><div><h1>{w.name}</h1><p class="muted">{KIND_TEXT[w.kind]}</p></div></div>
    <section class="card"><h2>Customers</h2>
      {customers.length ? <div class="table-wrap"><table><thead><tr><th>Customer</th><th>Licences you can see</th><th>Since</th></tr></thead><tbody>
        {customers.map((c) => <tr><td><a href={`/portal/partner/${w.id}/customers/${c.customer_id}`}>{c.name}</a>{c.waiting ? <span class="muted"> · request waiting</span> : null}</td><td>{c.licences}</td><td class="nowrap">{longDate(c.since)}</td></tr>)}
      </tbody></table></div> : <p>No customers yet. Invite one below. They choose whether to work with you.</p>}
    </section>
    {invitations.length ? <section class="card"><h2>Waiting for an answer</h2><div class="table-wrap"><table><thead><tr><th>Organisation</th><th>Sent to</th><th>Until</th><th></th></tr></thead><tbody>
      {invitations.map((i) => <tr><td>{i.organisation_name}</td><td>{i.email}</td><td class="nowrap">{longDate(i.expires_at)}</td><td>{manage ? <Post action={`/portal/partner/${w.id}/invitations/${i.id}/cancel`} csrf={csrf} label="Cancel" /> : null}</td></tr>)}
    </tbody></table></div></section> : null}
    {manage ? <section class="card"><h2>Invite a customer</h2><form method="post" action={`/portal/partner/${w.id}/invitations`}><Csrf token={csrf} />
      <div class="row"><div><label for="inv-org">Organisation name</label><input id="inv-org" name="organisationName" required maxlength={200} /></div><div><label for="inv-email">Email of someone who manages it</label><input id="inv-email" name="email" type="email" required /></div></div>
      <p class="muted">You will only see licences you supply, unless the customer approves more.</p><button type="submit">Send invitation</button></form></section> : null}
  </>;
};

export const PartnerCustomerPage = ({ d, customerId, devices, csrf, supportEmail }: { d: Awaited<ReturnType<typeof partnerCustomer>>; customerId: string; devices: PortalDevice[]; csrf: string; supportEmail: string }) => {
  const base = `/portal/partner/${d.workspace.id}`;
  const waiting = d.grants.find((g) => g.status === 'requested');
  const manage = d.workspace.role === 'owner' || d.workspace.role === 'admin';
  return <>
    <p><a href={base}>← {d.workspace.name}</a></p>
    <div class="page-head"><div><h1>{d.name}</h1><p class="muted">Your customer since {longDate(d.since)}</p></div></div>
    {d.licences.length ? d.licences.map((e) => <LicenceCard e={e} devices={devices.filter((x) => x.license_id === e.license_id)} can={{ download: e.access >= 2, release: e.access >= 2, keys: e.access >= 3 }} csrf={csrf} supportEmail={supportEmail}
      supplier={e.suppliedByUs ? 'You' : 'Not you: the customer gave you access'} />) : <p>There are no licences here that you can see.</p>}
    <section class="card"><h2>Ask for more access</h2>
      {d.grants.filter((g) => g.status === 'active' && (!g.expires_at || new Date(g.expires_at) > new Date())).map((g) => <p>You {LEVEL_TEXT[g.level!]} for {ASK_SCOPE[g.scope!]}{g.expires_at ? `, until ${longDate(g.expires_at)}` : ''}.</p>)}
      {waiting ? <p>Your request from {longDate(waiting.created_at)} is waiting for the customer.</p> : manage ? (
        <form method="post" action={`${base}/customers/${customerId}/access`}><Csrf token={csrf} />
          <div class="row"><div><label for="ask-scope">For</label><select id="ask-scope" name="scope"><option value="licence">Some licences</option><option value="unit">A region</option><option value="organisation">Every licence</option></select></div>
            <div><label for="ask-level">To do what</label><Levels id="ask-level" name="level" value="support" /></div></div>
          <label for="ask-reason">Why you need it</label><input id="ask-reason" name="reason" required minlength={3} maxlength={500} />
          <p class="muted">The customer reads this, chooses exactly what to allow and can end it at any time.</p><button type="submit">Ask the customer</button></form>) : <p class="muted">An owner or administrator of {d.workspace.name} can ask for more.</p>}
    </section>
  </>;
};

export const AccessPage = ({ views, csrf, fresh }: { views: AccessOverview[]; csrf: string; fresh: boolean }) => <>
  <h1>Partners and access</h1>
  <p class="muted">See who can reach your licences, and change it. Partners never see your invoices or people.</p>
  <p><a href="/portal/invitations">Invitations from partners</a></p>
  {views.length ? null : <p>You do not manage an organisation yet. Accepting an invitation lets you create one.</p>}
  {views.map((v) => <section class="account"><div class="page-head"><h2>{v.name}</h2></div>
    {v.grants.filter((g) => g.status === 'requested').map((g) => <article class="card" aria-labelledby={`g-${g.id}`}>
      <h3 id={`g-${g.id}`}>{g.partner_name} asks for access</h3>
      <p>{g.asked_by} asks for {ASK_SCOPE[g.requested_scope]}. They want to: {LEVELS.find(([l]) => l === g.requested_level)![1].toLowerCase()}.</p><p>Reason: {g.reason}</p>
      {fresh ? <form method="post" action={`/portal/access/grants/${g.id}/approve`}><Csrf token={csrf} />
        <fieldset><legend>Allow access to</legend>
          <p><label><input type="radio" name="scope" value="licence" checked={g.requested_scope === 'licence'} required /> The licences ticked here</label></p>
          <div class="choices">{v.licences.map((l) => <p><label><input type="checkbox" name="licenseIds" value={l.license_id} /> {l.label} <code>{l.license_id}</code></label></p>)}</div>
          {v.units.length ? <p><label><input type="radio" name="scope" value="unit" checked={g.requested_scope === 'unit'} /> One region:</label> <select name="unitId" aria-label="Region">{v.units.map((u) => <option value={u.id}>{u.name}</option>)}</select></p> : null}
          <p><label><input type="radio" name="scope" value="organisation" checked={g.requested_scope === 'organisation'} /> Every licence of {v.name}, including new ones</label></p></fieldset>
        <div class="row"><div><label for={`lv-${g.id}`}>They may</label><Levels id={`lv-${g.id}`} name="level" value={g.requested_level} /></div>
          <div><label for={`dy-${g.id}`}>For how long</label><select id={`dy-${g.id}`} name="days"><option value="30">30 days</option><option value="90" selected>90 days</option><option value="365">1 year</option><option value="">Until I end it</option></select></div></div>
        <button type="submit">Approve</button></form>
        : <p><a class="button" href="/portal/mfa?next=%2Fportal%2Faccess">Enter your authenticator code to approve</a></p>}
      <Post action={`/portal/access/grants/${g.id}/reject`} csrf={csrf} label="Decline" /></article>)}
    {v.partners.length ? <div class="card"><h3>Your partners</h3><div class="table-wrap"><table><thead><tr><th>Partner</th><th>Licences supplied</th><th>With those licences they can</th></tr></thead><tbody>
      {v.partners.map((p) => <tr><td>{p.name}{p.support_email ? <><br /><a href={`mailto:${p.support_email}`}>{p.support_email}</a></> : null}</td><td>{p.licences}</td>
        <td><form method="post" action={`/portal/access/${v.customerId}/supplied/${p.id}`}><Csrf token={csrf} /><Levels id={`sa-${p.id}`} name="level" value={p.supplied_access} none label={`What ${p.name} can do`} /> <button class="secondary" type="submit">Save</button></form></td></tr>)}
    </tbody></table></div>{fresh ? null : <p class="muted">Giving a partner more needs your <a href="/portal/mfa?next=%2Fportal%2Faccess">authenticator code</a>. Giving less does not.</p>}</div> : <p>No partner supplies {v.name}.</p>}
    {v.grants.some((g) => g.status === 'active') ? <div class="card"><h3>Extra access you approved</h3><div class="table-wrap"><table><thead><tr><th>Partner</th><th>Access</th><th>Until</th><th></th></tr></thead><tbody>
      {v.grants.filter((g) => g.status === 'active').map((g) => <tr><td>{g.partner_name}</td><td>{LEVEL_TEXT[g.level!]}, for {g.scope === 'unit' ? g.unit_name : g.scope === 'licence' ? `${g.licences} ${g.licences === 1 ? 'licence' : 'licences'}` : 'every licence'}</td>
        <td class="nowrap">{g.expires_at ? longDate(g.expires_at) : 'You end it'}</td><td><Post action={`/portal/access/grants/${g.id}/revoke`} csrf={csrf} label="End now" danger /></td></tr>)}
    </tbody></table></div></div> : null}
    <details class="card"><summary>Regions ({v.units.length})</summary><p class="muted">Group licences by state, division or office. You can then give a partner access to one region.</p>
      {v.units.length ? <ul>{v.units.map((u) => <li>{u.name}</li>)}</ul> : null}
      <form method="post" action={`/portal/access/${v.customerId}/units`}><Csrf token={csrf} /><label for={`un-${v.customerId}`}>New region</label><input id={`un-${v.customerId}`} name="name" required maxlength={100} /><button type="submit">Add region</button></form></details>
  </section>)}
</>;

export const InvitationsPage = ({ invitations, organisations, who, csrf }: { invitations: Awaited<ReturnType<typeof myInvitations>>; organisations: { customerId: string; name: string }[]; who: string; csrf: string }) => <>
  <h1>Invitations from partners</h1>
  {invitations.length ? null : <p>No open invitations for {who}. An invitation works only for the address it was sent to. If you expected one, sign in with that address or ask the partner to send it again.</p>}
  {invitations.map((i) => { const mine = organisations.filter((o) => o.customerId !== i.partnerId); return <section class="card" aria-labelledby={`i-${i.id}`}>
    <h2 id={`i-${i.id}`}>{i.partnerName}</h2>
    <p>{i.partnerName} wants to supply RePass Cloud software to <strong>{i.organisationName}</strong>. They will manage the licences they supply to you. They will not see your other licences, invoices or people. This invitation ends on {longDate(i.expiresAt)}.</p>
    <form method="post" action={`/portal/invitations/${i.id}/accept`}><Csrf token={csrf} />
      <fieldset><legend>Which organisation is this for?</legend>
        {mine.map((o) => <p><label><input type="radio" name="organisation" value={o.customerId} required /> {o.name}</label></p>)}
        <p><label><input type="radio" name="organisation" value="new" checked={!mine.length} required /> A new organisation:</label></p>
        <div class="row"><div><label for={`n-${i.id}`}>Legal name</label><input id={`n-${i.id}`} name="name" maxlength={200} autocomplete="organization" /></div>
          <div><label for={`c-${i.id}`}>Country</label><select id={`c-${i.id}`} name="country">{COUNTRIES.map((c) => <option value={c.code} selected={c.code === 'AU'}>{c.name}</option>)}</select></div>
          <div><label for={`t-${i.id}`}>ABN or tax number (optional)</label><input id={`t-${i.id}`} name="taxId" maxlength={64} /></div></div></fieldset>
      <button type="submit">Accept</button></form>
    <Post action={`/portal/invitations/${i.id}/decline`} csrf={csrf} label="Decline" /></section>; })}
</>;
