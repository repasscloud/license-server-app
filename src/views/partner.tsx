/** @jsxImportSource hono/jsx */
// Partner workspace, and the customer's page for deciding what partners may do.

import { COUNTRIES } from '../lib/countries.ts';
import { longDate } from '../lib/dates.ts';
import { KIND_TEXT, type PartnerKind } from '../services/access.ts';
import type { partnerAgreement } from '../services/partners.ts';
import type { myInvitations } from '../services/organisations.ts';
import type { AccessOverview, partnerCustomer, partnerCustomers } from '../services/workspaces.ts';
import { money } from '../lib/money.ts';
import { percent, type PartnerPrice } from '../services/partner-rates.ts';
import type { accountSummary } from '../services/partner-accounts.ts';
import { AccountCard } from './partner-orders.tsx';
import { AgreementText } from './agreement.tsx';
import { Csrf } from './layout.tsx';
import { LicenceCard, type PortalDevice } from './portal.tsx';

const LEVELS = [['view', 'See licence details'], ['support', 'See details, download files and release devices'], ['manage', 'Do all of that and change activation keys']] as const;
const LEVEL_TEXT: Record<string, string> = { view: 'can see licence details', support: 'can download files and release devices', manage: 'can manage licences, including activation keys' };
const ASK_SCOPE: Record<string, string> = { organisation: 'every licence', unit: 'one region', licence: 'chosen licences' };

const Levels = ({ id, name, value, none, label }: { id: string; name: string; value?: string; none?: boolean; label?: string }) => (
  <select id={id} name={name} aria-label={label}>{none ? <option value="none" selected={value === 'none'}>Nothing</option> : null}{LEVELS.map(([v, t]) => <option value={v} selected={v === value}>{t}</option>)}</select>);
const Post = ({ action, csrf, label, danger }: { action: string; csrf: string; label: string; danger?: boolean }) => (
  <form class="inline" method="post" action={action}><Csrf token={csrf} /><button class={danger ? 'danger' : 'secondary'} type="submit">{label}</button></form>);

type Lists = Awaited<ReturnType<typeof partnerCustomers>>;
export const PartnerHome = ({ w, customers, invitations, csrf }: { w: { id: string; name: string; kind: PartnerKind; role: string }; csrf: string } & Lists) => {
  const manage = w.role === 'owner' || w.role === 'admin';
  const orders = w.kind === 'reseller' && w.role !== 'member';
  return <>
    <div class="page-head"><div><h1>{w.name}</h1><p class="muted">{KIND_TEXT[w.kind]} · {w.kind !== 'reseller' && w.role !== 'member' ? <><a href={`/portal/partner/${w.id}/commissions`}>Commission</a> · </> : null}{orders ? <><a href={`/portal/partner/${w.id}/orders`}>Orders</a> · </> : null}<a href={`/portal/partner/${w.id}/prices`}>{w.kind === 'reseller' ? 'Your prices' : 'Your rates'}</a> · <a href={`/portal/partner/${w.id}/agreement`}>Agreement</a></p></div>{orders && customers.length ? <a class="button" href={`/portal/partner/${w.id}/orders/new`}>New order</a> : null}</div>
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
    <div class="page-head"><div><h1>{d.name}</h1><p class="muted">Your customer since {longDate(d.since)}</p></div>{d.workspace.kind === 'reseller' && d.workspace.role !== 'member' ? <a class="button" href={`${base}/orders/new?customer=${customerId}`}>Order a licence</a> : null}</div>
    {d.licences.length ? d.licences.map((e) => <LicenceCard e={e} devices={devices.filter((x) => x.license_id === e.license_id)} can={{ download: e.access >= 2, release: e.access >= 2, keys: e.access >= 3 }} csrf={csrf} supportEmail={supportEmail}
      supplier={e.suppliedByUs ? 'You' : 'Not you'} care={{ support: e.supportedByUs ? 'You' : 'Someone else', renewals: e.renewedByUs ? 'You' : 'Someone else' }} />) : <p>There are no licences here that you can see.</p>}
    <section class="card"><h2>Ask for more access</h2>
      {d.grants.filter((g) => g.status === 'active' && (!g.expires_at || new Date(g.expires_at) > new Date())).map((g) => <p>You {LEVEL_TEXT[g.level!]} for {ASK_SCOPE[g.scope!]}{g.expires_at ? `, until ${longDate(g.expires_at)}` : ''}.</p>)}
      {waiting ? <p>Your request from {longDate(waiting.created_at)} is waiting for the customer.</p> : manage ? (
        <form method="post" action={`${base}/customers/${customerId}/access`}><Csrf token={csrf} />
          <div class="row"><div><label for="ask-scope">For</label><select id="ask-scope" name="scope"><option value="licence">Some licences</option><option value="unit">A region</option><option value="organisation">Every licence</option></select></div>
            <div><label for="ask-level">To do what</label><Levels id="ask-level" name="level" value="support" /></div></div>
          <label for="ask-reason">Why you need it</label><input id="ask-reason" name="reason" required minlength={3} maxlength={500} />
          <p class="muted">The customer reads this, chooses exactly what to allow and can end it at any time.</p><button type="submit">Ask the customer</button></form>) : <p class="muted">An owner or administrator of {d.workspace.name} can ask for more.</p>}
    </section>
    {manage ? <details class="card"><summary>Stop working with {d.name}</summary><p>Their licences keep working. You lose access to them at once and cannot order for {d.name} again unless they accept a new invitation. What you owe us does not change.</p>
      <form method="post" action={`${base}/customers/${customerId}/end`}><Csrf token={csrf} /><label for="end-reason">Reason (kept in our records)</label><input id="end-reason" name="reason" required maxlength={500} /><button class="danger" type="submit">Stop working together</button></form></details> : null}
  </>;
};

export const AccessPage = ({ views, csrf, fresh }: { views: AccessOverview[]; csrf: string; fresh: boolean }) => <>
  <h1>Partners and access</h1>
  <p class="muted">See who can reach your licences, and change it. Partners never see your invoices or people.</p>
  <p><a href="/portal/invitations">Invitations from partners</a> · <a href="/portal/partner-application">Become a partner</a></p>
  {views.length ? null : <p>You do not manage an organisation yet. Accepting an invitation lets you create one.</p>}
  {views.map((v) => <section class="account"><div class="page-head"><h2>{v.name}</h2></div>
    {v.grants.filter((g) => g.status === 'requested').map((g) => <article class="card" aria-labelledby={`g-${g.id}`}>
      <h3 id={`g-${g.id}`}>{g.partner_name} asks for access</h3>
      <p>{g.asked_by} asks to {LEVELS.find(([l]) => l === g.requested_level)![1].toLowerCase()}, for {ASK_SCOPE[g.requested_scope]}.</p><p>Reason: {g.reason}</p>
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
    {v.returns.map((r) => <article class="card" aria-labelledby={`r-${r.id}`}>
      <h3 id={`r-${r.id}`}>{r.partner_name} asks to return a licence</h3>
      <p>{r.product}, licence {r.licence_ids.map((l) => <code>{l} </code>)}</p><p>Reason: {r.reason}</p>
      <p><strong>If you agree, this licence ends.</strong> If you decline, or do not answer by {longDate(new Date(r.asked_at.getTime() + 14 * 86_400_000))}, it keeps working. Any refund is between {r.partner_name} and RePass Cloud.</p>
      {fresh ? <form method="post" action={`/portal/access/${v.customerId}/returns/${r.id}`}><Csrf token={csrf} /><input type="hidden" name="decision" value="approve" />
        <p><label><input type="checkbox" name="removed" required /> <span>The licence file and activation key are removed from every computer and server.</span></label></p><button class="danger" type="submit">Agree and end the licence</button></form>
        : <p><a class="button" href="/portal/mfa?next=%2Fportal%2Faccess">Enter your authenticator code to agree</a></p>}
      <form method="post" action={`/portal/access/${v.customerId}/returns/${r.id}`}><Csrf token={csrf} /><input type="hidden" name="decision" value="decline" /><button class="secondary" type="submit">Decline and keep the licence</button></form></article>)}
    {v.partners.length ? <div class="card"><h3>Your partners</h3><div class="table-wrap"><table><thead><tr><th>Partner</th><th>Supplied</th><th>Looks after</th><th>With the licences they look after, they can</th></tr></thead><tbody>
      {v.partners.map((p) => <tr><td>{p.name}{p.support_email ? <><br /><a href={`mailto:${p.support_email}`}>{p.support_email}</a></> : null}</td><td>{p.licences}</td><td>{p.supports}</td>
        <td><form method="post" action={`/portal/access/${v.customerId}/supplied/${p.id}`}><Csrf token={csrf} /><Levels id={`sa-${p.id}`} name="level" value={p.supplied_access} none label={`What ${p.name} can do`} /> <button class="secondary" type="submit">Save</button></form></td></tr>)}
    </tbody></table></div>{fresh ? null : <p class="muted">Giving a partner more needs your <a href="/portal/mfa?next=%2Fportal%2Faccess">authenticator code</a>. Giving less does not.</p>}</div> : <p>No partner supplies {v.name}.</p>}
    {v.licences.length && (v.partners.length || v.licences.some((l) => l.renewals !== 'RePass Cloud')) ? <details class="card"><summary>Change who helps with, or renews, your licences</summary>
      <p class="muted">This decides who helps and who earns from later renewals. Earlier orders and invoices stay as they are, and so does what the earlier partner earned. Licences paid in one subscription renew together.</p>
      {fresh ? <form method="post" action={`/portal/access/${v.customerId}/move`}><Csrf token={csrf} />
        <fieldset><legend>What to change</legend><p><label><input type="radio" name="duty" value="both" required checked /> Everything: they take over the licence from now on</label></p><p><label><input type="radio" name="duty" value="support" required /> Only help and support, with the access that partner has above</label></p><p><label><input type="radio" name="duty" value="renewals" required /> Only future renewals</label></p></fieldset>
        <label for={`to-${v.customerId}`}>Give it to</label><select id={`to-${v.customerId}`} name="to">{v.partners.filter((p) => p.status === 'approved').map((p) => <option value={p.partner_id}>{p.name}{p.kind === 'reseller' ? '' : ' (you keep paying RePass Cloud)'}</option>)}<option value="direct">RePass Cloud</option></select>
        <fieldset><legend>Which licences</legend><div class="choices">{v.licences.map((l) => <p><label><input type="checkbox" name="licenseIds" value={l.license_id} /> <span>{l.label} <code>{l.license_id}</code><br /><span class="muted">Help: {l.support}. Renewals: {l.renewals}.</span></span></label></p>)}</div></fieldset>
        <label for={`mr-${v.customerId}`}>Reason</label><input id={`mr-${v.customerId}`} name="reason" required maxlength={500} /><button type="submit">Change</button></form>
        : <p><a class="button" href="/portal/mfa?next=%2Fportal%2Faccess">Enter your authenticator code to change this</a></p>}</details> : null}
    {v.partners.map((p) => <details class="card"><summary>Stop working with {p.name}</summary><p>Every licence keeps working. {p.name} loses access at once and cannot order for you. RePass Cloud helps with {p.supports === 1 ? 'the licence' : 'the licences'} it looks after until you choose someone else.</p>
      <form method="post" action={`/portal/access/${v.customerId}/end/${p.id}`}><Csrf token={csrf} /><label for={`er-${p.id}`}>Reason (kept in our records)</label><input id={`er-${p.id}`} name="reason" required maxlength={500} /><button class="danger" type="submit">Stop working together</button></form></details>)}
    {v.grants.some((g) => g.status === 'active') ? <div class="card"><h3>Extra access you approved</h3><div class="table-wrap"><table><thead><tr><th>Partner</th><th>Access</th><th>Until</th><th></th></tr></thead><tbody>
      {v.grants.filter((g) => g.status === 'active').map((g) => <tr><td>{g.partner_name}</td><td>{LEVEL_TEXT[g.level!]}, for {g.scope === 'unit' ? g.unit_name : g.scope === 'licence' ? `${g.licences} ${g.licences === 1 ? 'licence' : 'licences'}` : 'every licence'}</td>
        <td class="nowrap">{g.expires_at ? longDate(g.expires_at) : 'You end it'}</td><td><Post action={`/portal/access/grants/${g.id}/revoke`} csrf={csrf} label="End now" danger /></td></tr>)}
    </tbody></table></div></div> : null}
    {v.history.length ? <details class="card"><summary>Changes to who looks after your licences</summary><div class="table-wrap"><table><thead><tr><th>When</th><th>Licence</th><th>What</th><th>From</th><th>To</th><th>Why</th></tr></thead><tbody>
      {v.history.map((h) => <tr><td class="nowrap">{longDate(h.created_at)}</td><td><code>{h.license_id}</code></td><td>{h.duty === 'support' ? 'Help' : 'Renewals'}</td><td>{h.from_name}</td><td>{h.to_name}</td><td>{h.reason}</td></tr>)}</tbody></table></div></details> : null}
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

export const ApplyPage = ({ organisations, csrf, supportEmail }: { organisations: { customerId: string; name: string }[]; csrf: string; supportEmail: string }) => <>
  <h1>Become a partner</h1>
  <p>Sell or recommend RePass Cloud software. We review every application and email you the answer.</p>
  <form class="card" method="post" action="/portal/partner-application"><Csrf token={csrf} />
    <fieldset><legend>How do you want to work with us?</legend>
      {([['referral', 'You introduce customers. They buy from us, and you earn a commission.'], ['sales', 'You help customers choose and install. They buy from us, and you earn a higher commission.'], ['reseller', 'You buy at a discount, set your own prices and invoice your customers yourself.']] as const).map(([k, t]) =>
        <p><label><input type="radio" name="kind" value={k} required /> <span><strong>{KIND_TEXT[k]}.</strong> {t}</span></label></p>)}</fieldset>
    <fieldset><legend>Which organisation is applying?</legend>
      {organisations.map((o) => <p><label><input type="radio" name="organisation" value={o.customerId} required /> {o.name}</label></p>)}
      <p><label><input type="radio" name="organisation" value="new" checked={!organisations.length} required /> A new organisation:</label></p>
      <div class="row"><div><label for="ap-n">Legal name</label><input id="ap-n" name="name" maxlength={200} autocomplete="organization" /></div><div><label for="ap-c">Country</label><select id="ap-c" name="country">{COUNTRIES.map((c) => <option value={c.code} selected={c.code === 'AU'}>{c.name}</option>)}</select></div>
        <div><label for="ap-t">ABN or tax number</label><input id="ap-t" name="taxId" maxlength={64} /></div></div></fieldset>
    <div class="row"><div><label for="ap-s">Support email your customers can use</label><input id="ap-s" name="supportEmail" type="email" required /></div><div><label for="ap-w">Website (optional)</label><input id="ap-w" name="website" type="url" placeholder="https://" /></div></div>
    <label for="ap-a">About your business and your customers</label><textarea id="ap-a" name="about" rows={5} required minlength={10} maxlength={2000}></textarea>
    <p class="muted">You will need an authenticator app, and must accept a partner agreement once approved. Questions: <a href={`mailto:${supportEmail}`}>{supportEmail}</a></p>
    <button type="submit">Send application</button></form>
</>;

const STATUS_TEXT: Record<string, [string, string]> = {
  applied: ['We are reviewing your application', 'We will email you when we have decided. You do not need to do anything now.'],
  rejected: ['Your application was not approved', 'You can apply again when your situation changes.'],
  suspended: ['Your partner account is suspended', 'You cannot use the workspace for now. Your customers\' licences keep working.'],
  terminated: ['Your partner account has ended', 'Your customers\' licences keep working. They can ask us or another partner for help.'],
};
export const PartnerStatusPage = ({ name, status, supportEmail, account }: { name: string; status: string; supportEmail: string; account: Awaited<ReturnType<typeof accountSummary>> | null }) => <><div class="card"><p class="muted">{name}</p><h1>{STATUS_TEXT[status]?.[0] ?? status}</h1><p>{STATUS_TEXT[status]?.[1]}</p><p>Questions? <a href={`mailto:${supportEmail}`}>{supportEmail}</a></p></div>{account?.unpaid.length ? <AccountCard a={account} /> : null}</>;

type AgreementView = Awaited<ReturnType<typeof partnerAgreement>>;
export const AgreementPage = ({ a, partnerId, csrf }: { a: AgreementView; partnerId: string; csrf: string }) => {
  if (!a.current) return <div class="card"><h1>The agreement is not ready yet</h1><p>We will email you when you can accept it.</p></div>;
  const manage = a.role === 'owner' || a.role === 'admin';
  const before = a.accepted.find((x) => x.agreement_id !== a.current!.id);
  return <>
    {a.upToDate ? <p><a href={`/portal/partner/${partnerId}`}>← {a.name}</a></p> : null}
    <div class="card"><h1>{a.current.title}</h1><p class="muted">For {a.name}. Version {a.current.version}, published {longDate(a.current.published_at!)}.</p>
      {!a.upToDate && before ? <p><strong>We updated this agreement.</strong> {a.current.changes ? `What changed: ${a.current.changes}` : ''}</p> : null}
      <AgreementText body={a.current.body} /></div>
    {a.upToDate ? <p>Accepted by {a.accepted.find((x) => x.agreement_id === a.current!.id)!.accepted_name} on {longDate(a.accepted.find((x) => x.agreement_id === a.current!.id)!.accepted_at)}.</p>
      : manage ? <form class="card" method="post" action={`/portal/partner/${partnerId}/agreement`}><Csrf token={csrf} /><input type="hidden" name="agreementId" value={a.current.id} />
        <h2>Accept for {a.name}</h2><p><label class="check"><input type="checkbox" name="agree" value="yes" required /> <span>I have read this agreement, accept it for {a.name}, and am allowed to do so.</span></label></p>
        <label for="ag-name">Your full name</label><input id="ag-name" name="name" required minlength={2} maxlength={200} autocomplete="name" /><button type="submit">Accept</button></form>
      : <p class="card">An owner or administrator of {a.name} needs to accept this before your team can continue.</p>}
  </>;
};

export const PricesPage = ({ partnerId, kind, currency, prices }: { partnerId: string; kind: PartnerKind; currency: string; prices: PartnerPrice[] }) => <>
  <p><a href={`/portal/partner/${partnerId}`}>← Workspace</a></p><h1>{kind === 'reseller' ? 'Your prices' : 'Your commission'}</h1>
  <p class="muted">{kind === 'reseller' ? 'These prices are confidential. You decide what your customers pay you.' : 'You earn this when a customer buys through you and keeps the licence. Rates are confidential.'} All amounts are in {currency.toUpperCase()}{kind === 'reseller' ? '' : ', before tax'}.</p>
  {prices.length ? <div class="table-wrap"><table><thead><tr><th>Licence</th><th>Published price</th><th>{kind === 'reseller' ? 'Discount' : 'Rate'}</th><th>{kind === 'reseller' ? 'You pay' : 'You earn'}</th></tr></thead><tbody>
    {prices.map((p) => <tr><td>{p.name}</td><td class="nowrap">{money(p.unitAmount, currency)}{p.billing === 'recurring' ? ' (subscription, first payment)' : ''}</td><td>{percent(p.rateBps)}</td><td class="nowrap"><strong>{p.estimate ? 'up to ' : ''}{money(p.partnerAmount, currency)}</strong>{p.estimate ? <><br /><small class="muted">worked out without tax</small></> : null}{kind === 'reseller' ? <><br /><small class="muted">{p.tax}</small></> : null}</td></tr>)}
  </tbody></table></div> : <p>We have not set your rates yet. We will do this soon.</p>}
</>;
