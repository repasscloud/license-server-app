/** @jsxImportSource hono/jsx */
// Commission, as the partner sees it.

import { longDate } from '../lib/dates.ts';
import { money } from '../lib/money.ts';
import type { CommissionSale, commissionSummary, CommissionTotals } from '../services/commissions.ts';
import { percent } from '../services/partner-rates.ts';

export const COMMISSION_STATE: Record<CommissionSale['state'], string> = { waiting: 'Waiting', earned: 'Earned', cancelled: 'Cancelled: refunded or disputed' };
export const Totals = ({ totals }: { totals: CommissionTotals[] }) => totals.length ? <div class="table-wrap"><table><thead><tr><th>Currency</th><th>Waiting (first 7 days)</th><th>Earned</th><th>Paid</th><th>Still to be paid</th></tr></thead><tbody>
  {totals.map((t) => <tr><td>{t.currency.toUpperCase()}</td><td class="nowrap">{money(t.waiting, t.currency)}</td><td class="nowrap">{money(t.earned, t.currency)}</td><td class="nowrap">{money(t.paid, t.currency)}</td><td class="nowrap"><strong>{money(t.owed, t.currency)}</strong>{t.owed < 0 ? <><br /><small>Comes off later commission</small></> : null}</td></tr>)}
</tbody></table></div> : <p>No commission yet.</p>;
export const Sales = ({ sales }: { sales: CommissionSale[] }) => sales.length ? <div class="table-wrap"><table><thead><tr><th>Sold</th><th>Product</th><th>Rate</th><th>Commission</th><th>Status</th></tr></thead><tbody>
  {sales.map((s) => <tr><td class="nowrap">{longDate(s.created_at)}</td><td>{s.product}{s.renewal ? <><br /><small class="muted">Renewal</small></> : null}</td><td>{percent(s.rate_bps)}</td><td class="nowrap">{money(s.amount, s.currency)}</td><td>{COMMISSION_STATE[s.state]}{s.state === 'waiting' ? <><br /><small class="muted">Counts from {longDate(s.earned_at)}</small></> : null}</td></tr>)}
</tbody></table></div> : null;

type Summary = Awaited<ReturnType<typeof commissionSummary>>;
export const CommissionCard = ({ s, supportEmail }: { s: Summary; supportEmail: string }) => <section class="card"><h2>Commission</h2><Totals totals={s.totals} />
  <p class="muted">Amounts are without GST. To be paid, email a tax invoice to <a href={`mailto:${supportEmail}`}>{supportEmail}</a>. If you are registered for GST, add it.</p></section>;

export const CommissionsPage = ({ base, name, s, supportEmail }: { base: string; name: string; s: Summary; supportEmail: string }) => <>
  <p><a href={base}>← {name}</a></p><h1>Commission</h1>
  {s.link ? <section class="card"><h2>Your link and code</h2><p>Send people this link: <a href={s.link}>{s.link}</a></p><p>Or ask them to enter this code when they order: <strong><code>{s.code}</code></strong></p>
    <p class="muted">The link fills in the code for 30 days in the same browser. The buyer can see it and remove it. Tell people that you earn a commission. Your own organisation's purchases do not count. You also earn commission on each renewal while the customer leaves it with you.</p></section> : null}
  <CommissionCard s={s} supportEmail={supportEmail} />
  {s.sales.length ? <><h2>Sales</h2><Sales sales={s.sales} /></> : null}
  {s.payments.length ? <><h2>Payments to you</h2><div class="table-wrap"><table><thead><tr><th>When</th><th>Amount</th><th>Reference</th></tr></thead><tbody>
    {s.payments.filter((p) => !p.corrected && !p.correction).map((p) => <tr><td class="nowrap">{longDate(p.created_at)}</td><td class="nowrap">{money(p.amount, p.currency)}</td><td>{p.reference}</td></tr>)}</tbody></table></div></> : null}
</>;
