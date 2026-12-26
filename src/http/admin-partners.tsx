/** @jsxImportSource hono/jsx */
// /admin/partners — applications, partners and the agreements they accept.

import type { Hono } from 'hono';
import type { Child } from 'hono/jsx';
import { longDate } from '../lib/dates.ts';
import { KIND_TEXT, type PartnerKind } from '../services/access.ts';
import { listProducts } from '../services/catalogue.ts';
import { listRates, percent, RATE_RANGE, setPartnerRate } from '../services/partner-rates.ts';
import { staffOrders } from '../services/partner-orders.ts';
import { OrderTable } from '../views/partner-orders.tsx';
import * as partners from '../services/partners.ts';
import { AgreementText } from '../views/agreement.tsx';
import { Fact, Facts, Id } from '../views/console.tsx';
import { Badge, Csrf, fmt } from '../views/layout.tsx';
import type { AppEnv, Ctx } from './context.ts';
import { strOrNull } from './session.ts';

export interface AdminKit {
  render: (c: Ctx, p: { title: string; body: Child }, status?: number) => Response | Promise<Response>;
  action: (fn: (c: Ctx, f: Record<string, string>) => Promise<Response>) => (c: Ctx) => Promise<Response>;
  back: (c: Ctx, path: string, msg: string) => Response;
  can: (c: Ctx, permission: string) => boolean;
}

const KINDS = Object.entries(KIND_TEXT) as [PartnerKind, string][];

export function partnerAdmin(ui: Hono<AppEnv>, { render, action, back, can }: AdminKit): void {
  const db = (c: Ctx) => c.get('deps').sql;

  ui.get('/partners', async (c) => {
    const rows = await partners.listPartners(db(c), c.get('actor'));
    return render(c, { title: 'Partners', body: <>
      <div class="page-head"><h1>Partners</h1><p><a class="button secondary" href="/admin/partners/rates">Rates</a> <a class="button secondary" href="/admin/partners/agreements">Agreements</a></p></div>
      {c.get('deps').config.partnersEnabled ? null : <p class="card">The partner programme is switched off here. Partners cannot apply or sign in to a workspace until <code>PARTNERS_ENABLED</code> is <code>true</code>.</p>}
      {rows.length ? <div class="table-wrap"><table><thead><tr><th>Partner</th><th>Kind</th><th>Status</th><th>Agreement</th><th>Customers</th><th>Applied</th></tr></thead><tbody>
        {rows.map((r) => <tr><td><a href={`/admin/partners/${r.customer_id}`}>{r.name}</a></td><td>{KIND_TEXT[r.kind]}</td><td><Badge v={r.status} /></td><td>{r.status !== 'approved' ? '—' : r.accepted ? 'Accepted' : 'Waiting for them'}</td><td>{r.customers}</td><td class="nowrap">{fmt(r.created_at)}</td></tr>)}
      </tbody></table></div> : <p>No applications yet.</p>}</> });
  });

  /** One box for each product and kind. Empty removes the rate. */
  const rateTable = async (c: Ctx, kinds: [PartnerKind, string][], partnerId: string | null) => {
    const [products, rates, usual] = [await listProducts(db(c), { status: undefined, search: undefined, limit: 200, offset: 0 }), await listRates(db(c), c.get('actor'), partnerId), partnerId ? await listRates(db(c), c.get('actor')) : []];
    const edit = can(c, 'partners:manage');
    return <div class="table-wrap"><table><thead><tr><th>Product</th>{kinds.map(([k, t]) => <th>{t}<br /><small>{percent(RATE_RANGE[k][0])} to {percent(RATE_RANGE[k][1])} {k === 'reseller' ? 'off' : 'commission'}</small></th>)}</tr></thead><tbody>
      {products.map((p) => <tr><td>{p.name}</td>{kinds.map(([k, t]) => { const r = rates.find((x) => x.product_id === p.id && x.kind === k); const u = usual.find((x) => x.product_id === p.id && x.kind === k);
        return <td>{edit ? <form class="inline" method="post" action="/admin/partners/rates"><Csrf token={c.get('csrf')} /><input type="hidden" name="kind" value={k} /><input type="hidden" name="productId" value={p.id} />{partnerId ? <input type="hidden" name="partnerId" value={partnerId} /> : null}
          <input name="percent" type="number" step="0.01" min={RATE_RANGE[k][0] / 100} max={RATE_RANGE[k][1] / 100} value={r ? String(r.rate_bps / 100) : ''} placeholder={u ? `${u.rate_bps / 100} (usual)` : 'None'} aria-label={`${t} rate for ${p.name}, percent`} /><button class="secondary" type="submit">Save</button></form> : r ? percent(r.rate_bps) : u ? `${percent(u.rate_bps)} (usual)` : 'None'}</td>; })}</tr>)}
    </tbody></table></div>;
  };
  ui.get('/partners/rates', async (c) => render(c, { title: 'Partner rates', body: <>
    <p><a href="/admin/partners">← Partners</a></p><h1>Partner rates</h1>
    <p>These are the usual rates for each kind of partner. You can give one partner its own rate on its page. A product without a rate is not offered to those partners. Changes apply to new orders only.</p>
    {await rateTable(c, KINDS, null)}</> }));
  ui.post('/partners/rates', action(async (c, f) => {
    await setPartnerRate(db(c), c.get('actor'), { kind: f.kind, productId: f.productId, partnerId: strOrNull(f.partnerId), percent: strOrNull(f.percent) === null ? null : Number(f.percent) });
    return back(c, strOrNull(f.partnerId) ? `/admin/partners/${f.partnerId}` : '/admin/partners/rates', 'Rate saved');
  }));

  ui.get('/partners/agreements', async (c) => {
    const rows = await partners.listAgreements(db(c), c.get('actor'));
    return render(c, { title: 'Partner agreements', body: <>
      <p><a href="/admin/partners">← Partners</a></p><h1>Partner agreements</h1>
      <p>Each kind of partner accepts its own agreement before using the workspace, and again after you publish a new version. <strong>The first drafts are templates. Have a lawyer check them before you publish.</strong></p>
      {KINDS.map(([k, title]) => { const mine = rows.filter((r) => r.kind === k); const draft = mine.find((r) => r.status === 'draft'); const live = mine.find((r) => r.status === 'published'); const start = draft ?? live; return <section class="card"><h2>{title}</h2>
        <div class="table-wrap"><table><thead><tr><th>Version</th><th>Status</th><th>Accepted by</th><th>Published</th><th></th></tr></thead><tbody>
          {mine.map((r) => <tr><td>{r.version}</td><td><Badge v={r.status} /></td><td>{r.accepted}</td><td class="nowrap">{fmt(r.published_at)}</td><td><a href={`/admin/partners/agreements/${r.id}`}>Read</a></td></tr>)}</tbody></table></div>
        {can(c, 'partners:manage') && start ? <details><summary>{draft ? `Edit draft version ${draft.version}` : 'Write a new version'}</summary><form method="post" action={`/admin/partners/agreements/${k}/draft`}><Csrf token={c.get('csrf')} />
          <label for={`t-${k}`}>Title</label><input id={`t-${k}`} name="title" value={start.title} required /><label for={`c-${k}`}>What changed (partners read this)</label><input id={`c-${k}`} name="changes" value={draft?.changes ?? ''} maxlength={1000} />
          <label for={`b-${k}`}>Text. Start a heading with ## and a list item with a dash.</label><textarea id={`b-${k}`} name="body" rows={24} required>{start.body}</textarea><button type="submit">Save draft</button></form></details> : null}</section>; })}</> });
  });
  ui.get('/partners/agreements/:id', async (c) => {
    const a = (await partners.listAgreements(db(c), c.get('actor'))).find((r) => r.id === c.req.param('id'));
    if (!a) return render(c, { title: 'Agreement not found', body: <p>Agreement not found.</p> }, 404);
    return render(c, { title: a.title, body: <><p><a href="/admin/partners/agreements">← Agreements</a></p><div class="card"><h1>{a.title}</h1><p class="muted">{KIND_TEXT[a.kind]}, version {a.version} <Badge v={a.status} /></p>{a.changes ? <p>What changed: {a.changes}</p> : null}<AgreementText body={a.body} /></div>
      {a.status === 'draft' && can(c, 'partners:manage') ? <form class="card" method="post" action={`/admin/partners/agreements/${a.id}/publish`}><Csrf token={c.get('csrf')} /><p>Publishing is final. Every {KIND_TEXT[a.kind]} must accept this version before using the workspace again, and we email them now.</p><button type="submit">Publish version {a.version}</button></form> : null}</> });
  });
  ui.post('/partners/agreements/:kind/draft', action(async (c, f) => {
    const r = await partners.saveAgreementDraft(db(c), c.get('actor'), c.req.param('kind')!, { title: f.title, body: f.body ?? '', changes: f.changes });
    return back(c, `/admin/partners/agreements/${r.agreementId}`, `Draft version ${r.version} saved`);
  }));
  ui.post('/partners/agreements/:id/publish', action(async (c) => {
    const r = await partners.publishAgreement(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!);
    return back(c, '/admin/partners/agreements', `Version ${r.version} published`);
  }));

  ui.get('/partners/:id', action(async (c) => {
    const p = await partners.getPartner(db(c), c.get('actor'), c.req.param('id')!);
    const choices = p.status === 'applied' ? [['approve', 'Approve'], ['reject', 'Do not approve']] : p.status === 'approved' ? [['suspend', 'Suspend']] : p.status === 'suspended' ? [['reinstate', 'Reinstate']] : [];
    return render(c, { title: p.name, body: <>
      <p><a href="/admin/partners">← Partners</a></p><h1>{p.name} <Badge v={p.status} /></h1>
      <Facts><Fact label="Kind">{KIND_TEXT[p.kind]}</Fact><Fact label="Country">{p.country ?? '—'}</Fact><Fact label="ABN or tax number">{p.tax_id ?? '—'}</Fact><Fact label="Support email">{p.support_email ?? '—'}</Fact>
        <Fact label="Website">{p.website ? <a href={p.website} rel="noreferrer noopener">{p.website}</a> : '—'}</Fact><Fact label="Applied">{longDate(p.created_at)}{p.applied_by ? `, by ${p.applied_by}` : ''}</Fact><Fact label="Organisation"><Id v={p.customer_id} label="organisation ID" href={`/admin/customers/${p.customer_id}`} /></Fact></Facts>
      {p.about ? <section class="card"><h2>About them</h2><p>{p.about}</p></section> : null}
      {p.decision_reason ? <p>Last decision: {p.decision_reason}</p> : null}
      {can(c, 'partners:manage') && choices.length ? <form class="card" method="post" action={`/admin/partners/${p.customer_id}/decision`}><Csrf token={c.get('csrf')} /><h2>Decide</h2>
        <label for="reason">Reason (kept in the audit log, not sent to them)</label><input id="reason" name="reason" required minlength={3} maxlength={500} />
        {choices.map(([v, t]) => <button type="submit" name="decision" value={v} class={v === 'reject' || v === 'suspend' ? 'secondary' : ''}>{t}</button>)}</form> : null}
      {can(c, 'partners:manage') ? <details class="card"><summary>Change kind, currency or support email</summary><form method="post" action={`/admin/partners/${p.customer_id}`}><Csrf token={c.get('csrf')} />
        <div class="row"><div><label for="kind">Kind (they must accept that agreement)</label><select id="kind" name="kind">{KINDS.map(([k, t]) => <option value={k} selected={k === p.kind}>{t}</option>)}</select></div><div><label for="se">Support email</label><input id="se" name="supportEmail" type="email" value={p.support_email ?? ''} /></div><div><label for="cu">Currency</label><input id="cu" name="currency" value={p.currency.toUpperCase()} pattern="[A-Za-z]{3}" maxlength={3} required /></div></div><button type="submit">Save</button></form></details> : null}
      {p.status === 'applied' || p.status === 'rejected' ? null : <><h2>Rates for this partner</h2><p class="muted">Leave a box empty to use the usual rate.</p>{await rateTable(c, KINDS.filter(([k]) => k === p.kind), p.customer_id)}</>}
      {p.kind === 'reseller' ? <><h2>Orders</h2><OrderTable orders={await staffOrders(db(c), c.get('actor'), p.customer_id)} /></> : null}
      <h2>Agreements accepted</h2>
      {p.acceptances.length ? <div class="table-wrap"><table><thead><tr><th>Agreement</th><th>Accepted by</th><th>When</th></tr></thead><tbody>{p.acceptances.map((a) => <tr><td>{a.title}, version {a.version}</td><td>{a.accepted_name}<br />{a.accepted_email}</td><td class="nowrap">{fmt(a.accepted_at)}</td></tr>)}</tbody></table></div> : <p>None yet.</p>}
      <h2>Customers</h2>
      {p.customers.length ? <div class="table-wrap"><table><thead><tr><th>Customer</th><th>Status</th><th>Since</th></tr></thead><tbody>{p.customers.map((x) => <tr><td><a href={`/admin/customers/${x.customer_id}`}>{x.name}</a></td><td><Badge v={x.status} /></td><td class="nowrap">{fmt(x.created_at)}</td></tr>)}</tbody></table></div> : <p>None yet.</p>}
    </> });
  }));
  ui.post('/partners/:id', action(async (c, f) => {
    await partners.updatePartner(db(c), c.get('actor'), c.req.param('id')!, { kind: f.kind, ...(strOrNull(f.currency) ? { currency: f.currency } : {}), ...(strOrNull(f.supportEmail) ? { supportEmail: f.supportEmail } : {}) });
    return back(c, `/admin/partners/${c.req.param('id')}`, 'Saved');
  }));
  ui.post('/partners/:id/decision', action(async (c, f) => {
    const r = await partners.decidePartner(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!, { decision: f.decision, reason: f.reason ?? '' });
    return back(c, `/admin/partners/${c.req.param('id')}`, `Partner is now ${r.status}. We emailed them.`);
  }));
}
