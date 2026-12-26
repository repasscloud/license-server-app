/** @jsxImportSource hono/jsx */
// /admin/partners — applications, partners and the agreements they accept.

import type { Hono } from 'hono';
import type { Child } from 'hono/jsx';
import { longDate } from '../lib/dates.ts';
import { KIND_TEXT, type PartnerKind } from '../services/access.ts';
import { listProducts } from '../services/catalogue.ts';
import { listRates, percent, RATE_RANGE, setPartnerRate } from '../services/partner-rates.ts';
import { decideReturn, outcomeText } from '../services/partner-returns.ts';
import { collectHeldOrder } from '../services/billing.ts';
import { heldOrders, staffOrders, staffUnpaidOrders } from '../services/partner-orders.ts';
import { correctCommissionPayment, payCommission, staffCommissions } from '../services/commissions.ts';
import { Sales, Totals } from '../views/commissions.tsx';
import { partnerLicences } from '../services/handover.ts';
import { toCsv } from '../lib/csv.ts';
import * as accounts from '../services/partner-accounts.ts';
import { invoiceNumber } from '../services/invoices.ts';
import { invalid } from '../lib/errors.ts';
import { money, moneyInput, parseMoney } from '../lib/money.ts';
import { OrderTable, termsText } from '../views/partner-orders.tsx';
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
    const rows = await partners.listPartners(db(c), c.get('actor'), c.get('deps').stripe.livemode);
    return render(c, { title: 'Partners', body: <>
      <div class="page-head"><h1>Partners</h1><p><a class="button secondary" href="/admin/partners/rates">Rates</a> <a class="button secondary" href="/admin/partners/agreements">Agreements</a></p></div>
      {c.get('deps').config.partnersEnabled ? null : <p class="card">The partner programme is switched off here. Partners cannot apply or sign in to a workspace until <code>PARTNERS_ENABLED</code> is <code>true</code>.</p>}
      {rows.length ? <div class="table-wrap"><table><thead><tr><th>Partner</th><th>Kind</th><th>Status</th><th>Agreement</th><th>Customers</th><th>Owes</th><th>Commission to pay</th><th>Applied</th></tr></thead><tbody>
        {rows.map((r) => <tr><td><a href={`/admin/partners/${r.customer_id}`}>{r.name}</a></td><td>{KIND_TEXT[r.kind]}</td><td><Badge v={r.status} /></td><td>{r.status !== 'approved' ? '—' : r.accepted ? 'Accepted' : 'Waiting for them'}</td><td>{r.customers}</td><td class="nowrap">{r.owed ? money(r.owed, r.currency) : '—'}{r.overdue ? <><br /><strong class="danger-text">{money(r.overdue, r.currency)} overdue</strong></> : null}</td><td class="nowrap">{r.commission.length ? r.commission.map((y) => money(y.owed, y.currency)).join(', ') : '—'}</td><td class="nowrap">{fmt(r.created_at)}</td></tr>)}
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
  /** Terms, what is owed, and every order of a reseller, or of a partner that used to be one. */
  const account = async (c: Ctx, id: string, kind: PartnerKind) => {
    const [a, orders] = [await accounts.staffAccount(db(c), c.get('actor'), id, c.get('deps').stripe.livemode), await staffOrders(db(c), c.get('actor'), id)];
    const held = await heldOrders(db(c), c.get('actor'), id, c.get('deps').stripe.livemode);
    const reseller = kind === 'reseller', edit = can(c, 'partners:manage'), csrf = c.get('csrf');
    if (!reseller && !orders.length && !a.entries.length) return null;
    const KIND: Record<string, string> = { payment: 'Payment', correction: 'Taken back', cancelled: 'Order cancelled', returned: 'Returned', credit_added: 'Credit added', credit_taken: 'Credit taken back', credit_paid: 'Credit paid out', credit_unpaid: 'Payout taken back' };
    return <>
      <h2>{reseller ? 'Payment terms' : 'From when they were a reseller'}</h2><p>{reseller ? termsText(a) : null} Owes <strong>{money(a.owed, a.currency)}</strong>{a.overdue ? <>, <strong class="danger-text">{money(a.overdue, a.currency)} overdue</strong></> : null}.</p>
      {edit && reseller ? <form class="card" method="post" action={`/admin/partners/${id}/terms`}><Csrf token={csrf} /><div class="row">
        <div><label for="td">Days to pay (0: with each order)</label><input id="td" name="termsDays" type="number" min={0} max={365} value={String(a.termsDays)} required list="usual-terms" /><datalist id="usual-terms"><option value="0" /><option value="14" /><option value="30" /></datalist></div>
        <div><label for="cl">Credit limit, {a.currency.toUpperCase()} (empty: no account)</label><input id="cl" name="creditLimit" inputmode="decimal" value={a.creditLimit === null ? '' : moneyInput(a.creditLimit, a.currency)} /></div></div>
        <p class="muted">With an account, licences are issued before payment, up to the limit. Without one, an invoiced licence is issued when you record its payment. Changes apply to new orders.</p><button type="submit">Save terms</button></form> : null}
      {a.returns.length ? <><h2>Returns</h2>{a.returns.map((r) => <form class="card" method="post" action={`/admin/partner-returns/${r.id}`}><Csrf token={csrf} /><input type="hidden" name="partnerId" value={id} />
        <p><strong>{r.product} for {r.organisation_name}</strong>, asked {fmt(r.requested_at)} by {r.requested_by}</p><p>Reason: {r.reason}</p><p>If you approve: {outcomeText(r, r.currency, true)} The licence ends at once.</p>
        {r.status === 'customer' ? <p class="muted">The customer moved this licence and must agree first. Nothing to do yet.</p> : r.customer_agreed_at ? <p>The customer agreed on {fmt(r.customer_agreed_at)}.</p> : null}
        {edit && r.status === 'requested' ? <><label for={`no-${r.id}`}>Note (sent to them if you decline)</label><input id={`no-${r.id}`} name="note" required maxlength={500} /><button name="decision" value="approve" type="submit">Approve</button> <button class="secondary" name="decision" value="decline" type="submit">Decline</button></> : null}</form>)}</> : null}
      {a.credit < 0 ? <p>They spent <strong>{money(-a.credit, a.currency)}</strong> of credit that was later taken back. It comes off their next credit.</p> : null}
      {a.otherCredit.map((o) => <p>They also have <strong>{money(o.balance, o.currency)}</strong> of credit. To pay it out, set their currency back to {o.currency.toUpperCase()} first.</p>)}
      {a.credit > 0 ? <><h2>Account credit</h2><p>They have <strong>{money(a.credit, a.currency)}</strong> to spend. Their next order uses it first.</p>
        {edit ? <details class="card"><summary>Pay it to their bank instead</summary><form method="post" action={`/admin/partners/${id}/credit-payments`}><Csrf token={csrf} /><div class="row">
          <div><label for="cp">Amount sent, {a.currency.toUpperCase()}</label><input id="cp" name="amount" inputmode="decimal" value={moneyInput(a.credit, a.currency)} required /></div>
          <div><label for="cpr">Bank reference</label><input id="cpr" name="reference" required maxlength={200} /></div></div><p class="muted">Send the money first. This only records it.</p><button type="submit">Record</button></form></details> : null}</> : null}
      {held.length ? <><h2>Payments on hold</h2><p>These card payments arrived after the payment page had closed and the account credit was given back. Refund the payment in Stripe, or collect the missing amount and record it here to issue the licence.</p>
        {held.map((o) => <div class="card"><p><strong>{o.product} for {o.organisation_name}</strong>: {money(o.total, o.currency)}. Paid by card: {money(o.card, o.currency)}. Missing: <strong>{money(o.missing, o.currency)}</strong>.</p><p class="muted">Stripe payment <code>{o.payment}</code></p>
          {edit ? <form method="post" action={`/admin/partner-orders/${o.id}/collect`}><Csrf token={csrf} /><input type="hidden" name="partnerId" value={id} /><input type="hidden" name="currency" value={o.currency} /><div class="row">
            <div><label for={`ha-${o.id}`}>Amount collected, {o.currency.toUpperCase()}</label><input id={`ha-${o.id}`} name="amount" inputmode="decimal" value={moneyInput(o.missing, o.currency)} required /></div>
            <div><label for={`hr-${o.id}`}>Bank reference</label><input id={`hr-${o.id}`} name="reference" required maxlength={150} /></div></div><button type="submit">Record and issue the licence</button></form> : null}</div>)}</> : null}
      <h2>Orders</h2><OrderTable orders={orders} />
      {edit ? (await staffUnpaidOrders(db(c), c.get('actor'), id)).map((o) => <details class="card"><summary>Invoice {o.invoice_no === null ? '' : invoiceNumber(c.get('deps').config, o.invoice_no, o.livemode)} for {o.organisation_name}: {money(o.owed, o.currency)} owed, due {longDate(o.due_at!)}</summary>
        <form method="post" action={`/admin/partner-orders/${o.id}/payments`}><Csrf token={csrf} /><input type="hidden" name="partnerId" value={id} /><input type="hidden" name="currency" value={o.currency} /><div class="row">
          <div><label for={`am-${o.id}`}>Amount received, {o.currency.toUpperCase()}</label><input id={`am-${o.id}`} name="amount" inputmode="decimal" value={moneyInput(o.owed, o.currency)} required /></div>
          <div><label for={`re-${o.id}`}>Bank reference</label><input id={`re-${o.id}`} name="reference" required maxlength={200} /></div></div><button type="submit">Record payment</button></form>
        {o.state === 'invoiced' && o.owed === o.total - o.credit ? <form method="post" action={`/admin/partner-orders/${o.id}/cancel`}><Csrf token={csrf} /><input type="hidden" name="partnerId" value={id} /><button class="secondary" type="submit">Cancel this order</button></form> : null}</details>) : null}
      {a.entries.length ? <><h2>Payments and credits</h2><div class="table-wrap"><table><thead><tr><th>When</th><th>What</th><th>Amount</th><th>Reference</th><th></th></tr></thead><tbody>
        {a.entries.map((e) => <tr><td class="nowrap">{fmt(e.created_at)}</td><td>{KIND[e.kind] ?? e.kind}{e.product ? <><br /><small class="muted">{e.product}</small></> : null}</td><td class="nowrap">{money(e.amount, e.currency)}</td><td>{e.reference}<br /><small class="muted">{e.created_by}</small></td>
          <td>{!['payment', 'credit_paid'].includes(e.kind) ? null : e.corrected ? 'Taken back' : edit ? <details><summary>Take back</summary><form method="post" action={`/admin/partner-payments/${e.id}/correct`}><Csrf token={csrf} /><input type="hidden" name="partnerId" value={id} /><label for={`wh-${e.id}`}>Why</label><input id={`wh-${e.id}`} name="reason" required minlength={3} maxlength={200} /><button class="danger" type="submit">Take back</button></form></details> : null}</td></tr>)}
      </tbody></table></div></> : null}</>;
  };
  /** Referral and sales partners, and anyone that still has commission from before. */
  const commission = async (c: Ctx, id: string, kind: PartnerKind) => {
    const s = await staffCommissions(db(c), c.get('actor'), id, c.get('deps').stripe.livemode);
    if (kind === 'reseller' && !s.totals.length) return null;
    const edit = can(c, 'partners:manage'), csrf = c.get('csrf');
    return <><h2>Commission</h2><Totals totals={s.totals} />
      {edit ? s.totals.filter((t) => t.owed > 0).map((t) => <form class="card" method="post" action={`/admin/partners/${id}/commission-payments`}><Csrf token={csrf} /><input type="hidden" name="currency" value={t.currency} /><h3>Record a payment in {t.currency.toUpperCase()}</h3><div class="row">
        <div><label for={`ca-${t.currency}`}>Amount without GST</label><input id={`ca-${t.currency}`} name="amount" inputmode="decimal" value={moneyInput(t.owed, t.currency)} required /></div>
        <div><label for={`cr-${t.currency}`}>Bank reference</label><input id={`cr-${t.currency}`} name="reference" required maxlength={200} /></div></div>
        <p class="muted">Get their tax invoice and send the money first. This only records it.</p><button type="submit">Record payment</button></form>) : null}
      <Sales sales={s.sales} />
      {s.payments.length ? <><h3>Commission payments</h3><div class="table-wrap"><table><thead><tr><th>When</th><th>Amount</th><th>Reference</th><th></th></tr></thead><tbody>{s.payments.map((y) => <tr><td class="nowrap">{fmt(y.created_at)}</td><td class="nowrap">{money(y.amount, y.currency)}</td><td>{y.reference}</td>
        <td>{y.correction ? 'Correction' : y.corrected ? 'Taken back' : edit ? <details><summary>Take back</summary><form method="post" action={`/admin/commission-payments/${y.id}/correct`}><Csrf token={csrf} /><label for={`cw-${y.id}`}>Why</label><input id={`cw-${y.id}`} name="reason" required minlength={3} maxlength={200} /><button class="danger" type="submit">Take back</button></form></details> : null}</td></tr>)}</tbody></table></div></> : null}</>;
  };
  const amount = (text: string | undefined, currency: string) => { const n = parseMoney(text ?? '', currency); if (n === null) throw invalid(`Enter an amount such as ${moneyInput(150000, currency)}`); return n; };
  ui.post('/partners/:id/terms', action(async (c, f) => {
    const id = c.req.param('id')!, { currency } = await accounts.staffAccount(db(c), c.get('actor'), id, c.get('deps').stripe.livemode);
    await accounts.setTerms(db(c), c.get('actor'), id, { termsDays: Number(f.termsDays || 0), creditLimit: strOrNull(f.creditLimit) ? amount(f.creditLimit, currency) : null });
    return back(c, `/admin/partners/${id}`, 'Terms saved');
  }));
  ui.post('/partners/:id/commission-payments', action(async (c, f) => {
    const id = c.req.param('id')!;
    await payCommission(db(c), c.get('actor'), id, { amount: amount(f.amount, f.currency ?? ''), currency: f.currency, reference: f.reference ?? '' }, c.get('deps').stripe.livemode);
    return back(c, `/admin/partners/${id}`, 'Commission payment recorded');
  }));
  ui.post('/commission-payments/:id/correct', action(async (c, f) => {
    const r = await correctCommissionPayment(db(c), c.get('actor'), c.req.param('id')!, f.reason ?? '');
    return back(c, `/admin/partners/${r.partnerId}`, 'Payment taken back');
  }));
  ui.post('/partner-orders/:id/payments', action(async (c, f) => {
    const r = await accounts.recordPayment(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!, { amount: amount(f.amount, f.currency ?? ''), reference: f.reference ?? '' });
    return back(c, `/admin/partners/${f.partnerId}`, r.delivered ? 'Payment recorded and licence issued' : 'Payment recorded');
  }));
  ui.post('/partner-orders/:id/collect', action(async (c, f) => {
    await collectHeldOrder(db(c), c.get('deps').config, c.get('deps').stripe, c.get('actor'), c.req.param('id')!, { amount: amount(f.amount, f.currency ?? ''), reference: f.reference ?? '' });
    return back(c, `/admin/partners/${f.partnerId}`, 'Licence issued');
  }));
  ui.post('/partner-orders/:id/cancel', action(async (c, f) => {
    await accounts.staffCancelOrder(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!);
    return back(c, `/admin/partners/${f.partnerId}`, 'Order cancelled');
  }));
  ui.post('/partner-returns/:id', action(async (c, f) => {
    const r = await decideReturn(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!, { decision: f.decision, note: f.note ?? '' });
    return back(c, `/admin/partners/${f.partnerId}`, r.status === 'done' ? 'Return approved' : r.status === 'customer' ? 'The licence has moved, so we asked the customer to agree first' : 'Return declined');
  }));
  ui.post('/partners/:id/credit-payments', action(async (c, f) => {
    const id = c.req.param('id')!, live = c.get('deps').stripe.livemode, { currency } = await accounts.staffAccount(db(c), c.get('actor'), id, live);
    await accounts.payOutCredit(db(c), c.get('actor'), id, { amount: amount(f.amount, currency), reference: f.reference ?? '' }, live);
    return back(c, `/admin/partners/${id}`, 'Payment recorded');
  }));
  ui.post('/partner-payments/:id/correct', action(async (c, f) => {
    await accounts.correctPayment(db(c), c.get('actor'), c.req.param('id')!, f.reason ?? '');
    return back(c, `/admin/partners/${f.partnerId}`, 'Payment taken back');
  }));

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
    const choices = p.status === 'applied' ? [['approve', 'Approve'], ['reject', 'Do not approve']] : p.status === 'approved' ? [['suspend', 'Suspend'], ['terminate', 'End the partnership']] : p.status === 'suspended' ? [['reinstate', 'Reinstate'], ['terminate', 'End the partnership']] : [];
    return render(c, { title: p.name, body: <>
      <p><a href="/admin/partners">← Partners</a></p><h1>{p.name} <Badge v={p.status} /></h1>
      <Facts><Fact label="Kind">{KIND_TEXT[p.kind]}</Fact><Fact label="Country">{p.country ?? '—'}</Fact><Fact label="ABN or tax number">{p.tax_id ?? '—'}</Fact><Fact label="Support email">{p.support_email ?? '—'}</Fact>
        <Fact label="Website">{p.website ? <a href={p.website} rel="noreferrer noopener">{p.website}</a> : '—'}</Fact><Fact label="Applied">{longDate(p.created_at)}{p.applied_by ? `, by ${p.applied_by}` : ''}</Fact><Fact label="Organisation"><Id v={p.customer_id} label="organisation ID" href={`/admin/customers/${p.customer_id}`} /></Fact></Facts>
      {p.about ? <section class="card"><h2>About them</h2><p>{p.about}</p></section> : null}
      {p.decision_reason ? <p>Last decision: {p.decision_reason}</p> : null}
      {can(c, 'partners:manage') && choices.length ? <form class="card" method="post" action={`/admin/partners/${p.customer_id}/decision`}><Csrf token={c.get('csrf')} /><h2>Decide</h2>
        <label for="reason">Reason (kept in the audit log, not sent to them)</label><input id="reason" name="reason" required minlength={3} maxlength={500} />
        {choices.some(([v]) => v === 'terminate') ? <p class="muted">Ending the partnership is permanent and ends its work with every customer. Their licences keep working, and we look after them. What the partner owes stays due.</p> : null}
        {choices.map(([v, t]) => <button type="submit" name="decision" value={v} class={v === 'terminate' ? 'danger' : v === 'reject' || v === 'suspend' ? 'secondary' : ''}>{t}</button>)}</form> : null}
      {can(c, 'partners:manage') ? <details class="card"><summary>Change kind, currency or support email</summary><form method="post" action={`/admin/partners/${p.customer_id}`}><Csrf token={c.get('csrf')} />
        <div class="row"><div><label for="kind">Kind (they must accept that agreement)</label><select id="kind" name="kind">{KINDS.map(([k, t]) => <option value={k} selected={k === p.kind}>{t}</option>)}</select></div><div><label for="se">Support email</label><input id="se" name="supportEmail" type="email" value={p.support_email ?? ''} /></div><div><label for="cu">Currency</label><input id="cu" name="currency" value={p.currency.toUpperCase()} pattern="[A-Za-z]{3}" maxlength={3} required /></div></div><button type="submit">Save</button></form></details> : null}
      {p.status === 'applied' || p.status === 'rejected' ? null : <><h2>Rates for this partner</h2><p class="muted">Leave a box empty to use the usual rate.</p>{await rateTable(c, KINDS.filter(([k]) => k === p.kind), p.customer_id)}</>}
      {await account(c, p.customer_id, p.kind)}
      {await commission(c, p.customer_id, p.kind)}
      <h2>Agreements accepted</h2>
      {p.acceptances.length ? <div class="table-wrap"><table><thead><tr><th>Agreement</th><th>Accepted by</th><th>When</th></tr></thead><tbody>{p.acceptances.map((a) => <tr><td>{a.title}, version {a.version}</td><td>{a.accepted_name}<br />{a.accepted_email}</td><td class="nowrap">{fmt(a.accepted_at)}</td></tr>)}</tbody></table></div> : <p>None yet.</p>}
      <h2>Customers</h2>
      <p><a href={`/admin/partners/${p.customer_id}/licences.csv`}>Download its licences (CSV)</a>: who supplied, supports and renews each one.</p>
      {p.customers.length ? <div class="table-wrap"><table><thead><tr><th>Customer</th><th>Status</th><th>Since</th></tr></thead><tbody>{p.customers.map((x) => <tr><td><a href={`/admin/customers/${x.customer_id}`}>{x.name}</a></td><td><Badge v={x.status} /></td><td class="nowrap">{fmt(x.created_at)}</td></tr>)}</tbody></table></div> : <p>None yet.</p>}
    </> });
  }));
  ui.post('/partners/:id', action(async (c, f) => {
    await partners.updatePartner(db(c), c.get('actor'), c.req.param('id')!, { kind: f.kind, ...(strOrNull(f.currency) ? { currency: f.currency } : {}), ...(strOrNull(f.supportEmail) ? { supportEmail: f.supportEmail } : {}) });
    return back(c, `/admin/partners/${c.req.param('id')}`, 'Saved');
  }));
  ui.get('/partners/:id/licences.csv', action(async (c) => {
    const id = c.req.param('id')!;
    await partners.getPartner(db(c), c.get('actor'), id);
    const rows = await partnerLicences(db(c), c.get('actor'), id);
    const cols = ['licence', 'customer', 'product', 'status', 'supplied_by', 'support_by', 'renewal_by', 'expires_at', 'created_at'] as const;
    return new Response(toCsv([...cols], rows.map((r) => cols.map((k) => r[k]))), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="partner-licences-${id}.csv"`, 'cache-control': 'private, no-store' } });
  }));
  ui.post('/partners/:id/decision', action(async (c, f) => {
    const r = await partners.decidePartner(db(c), c.get('deps').config, c.get('actor'), c.req.param('id')!, { decision: f.decision, reason: f.reason ?? '' });
    return back(c, `/admin/partners/${c.req.param('id')}`, `Partner is now ${r.status}. We emailed them.`);
  }));
}
