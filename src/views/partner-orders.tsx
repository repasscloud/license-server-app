/** @jsxImportSource hono/jsx */
// Reseller orders: the list, the order form and one order.

import { longDate } from '../lib/dates.ts';
import { money } from '../lib/money.ts';
import type { PartnerKind } from '../services/access.ts';
import type { accountSummary } from '../services/partner-accounts.ts';
import { ANSWER_DAYS, outcomeText, RETURN_DAYS } from '../services/partner-returns.ts';
import type { OrderState, OrderView } from '../services/partner-orders.ts';
import { percent, type PartnerPrice } from '../services/partner-rates.ts';
import { Csrf } from './layout.tsx';

const STATE: Record<OrderState, string> = { to_pay: 'Waiting for payment', invoiced: 'Invoice sent', paying: 'Payment on its way', checking: 'We are checking this order', not_paid: 'Not paid', delivered: 'Delivered', refunded: 'Refunded', part_refunded: 'Partly refunded', disputed: 'Payment disputed', cancelled: 'Cancelled' };

export const OrderTable = ({ orders, base }: { orders: OrderView[]; base?: string }) => orders.length ? <div class="table-wrap"><table><thead><tr><th>Order</th><th>Customer</th><th>Placed</th><th>Total</th><th>Status</th></tr></thead><tbody>
  {orders.map((o) => <tr><td>{base ? <a href={`${base}/orders/${o.id}`}>{o.product}</a> : o.product}{o.quantity > 1 ? ` × ${o.quantity}` : ''}{o.reference ? <><br /><small class="muted">{o.reference}</small></> : null}</td><td>{o.organisation_name}</td>
    <td class="nowrap">{longDate(o.created_at)}</td><td class="nowrap">{money(o.total, o.currency)}</td><td>{STATE[o.state]}{o.owed > 0 ? <><br /><small class={o.overdue ? 'danger-text' : 'muted'}>{money(o.owed, o.currency)} {o.overdue ? 'overdue since' : 'due'} {longDate(o.due_at!)}</small></> : null}</td></tr>)}
</tbody></table></div> : <p>No orders yet.</p>;

type Account = Awaited<ReturnType<typeof accountSummary>>;
export const termsText = (a: { termsDays: number; creditLimit: number | null; currency: string }) =>
  !a.termsDays ? 'Pay with each order.' : a.creditLimit === null ? `Invoice due in ${a.termsDays} days. We issue the licence when it is paid.` : `Account: licences are issued at once. Invoices are due in ${a.termsDays} days. Limit ${money(a.creditLimit, a.currency)}.`;
export const AccountCard = ({ a }: { a: Account }) => a.termsDays || a.unpaid.length || a.credit || a.otherCredit.length ? <section class="card"><h2>Your account</h2><p>{termsText(a)}</p>
  <p><strong>You owe {money(a.owed, a.currency)}</strong>{a.overdue ? <span class="danger-text">, of which {money(a.overdue, a.currency)} is overdue</span> : null}{a.available === null ? null : `. You can still order for ${money(a.available, a.currency)}`}.</p>
  {a.credit < 0 ? <p><strong>{money(-a.credit, a.currency)} of credit you spent was taken back</strong>, because the card payment behind it was refunded too. It comes off your next credit.</p> : null}
  {a.otherCredit.map((o) => <p>You also have {money(o.balance, o.currency)} of credit from before your currency changed. Ask us to pay it out.</p>)}
  {a.credit > 0 ? <p><strong>You have {money(a.credit, a.currency)} of credit.</strong> Your next order uses it first.</p> : null}
  {a.unpaid.length ? <><div class="table-wrap"><table><thead><tr><th>Invoice</th><th>For</th><th>Due</th><th>Owed</th></tr></thead><tbody>
    {a.unpaid.map((u) => <tr><td><a href={`/portal/invoices/${u.invoice_id}.pdf`}>{u.invoiceNo}</a></td><td>{u.product}, {u.organisation_name}</td><td class="nowrap">{longDate(u.due_at)}{u.overdue ? <strong class="danger-text"> (overdue)</strong> : null}</td><td class="nowrap">{money(u.owed, a.currency)}</td></tr>)}
  </tbody></table></div><p>To pay, quote the invoice number. {a.howToPay}</p></> : null}</section> : null;

export const OrdersPage = ({ base, orders, account }: { base: string; orders: OrderView[]; account: Account }) => <>
  <p><a href={base}>← Workspace</a></p><div class="page-head"><h1>Orders</h1><a class="button" href={`${base}/orders/new`}>New order</a></div><AccountCard a={account} /><OrderTable orders={orders} base={base} /></>;

export const NewOrderPage = ({ base, customers, chosen, currency, prices, account, idempotencyKey, csrf }: { account: Account; base: string; customers: { customer_id: string; name: string }[]; chosen: string; kind: PartnerKind; currency: string; prices: PartnerPrice[]; idempotencyKey: string; csrf: string }) => <>
  <p><a href={base}>← Workspace</a></p><h1>New order</h1>
  {!customers.length ? <p>You need a customer first. <a href={base}>Invite one</a>, then order when they accept.</p> : !prices.length ? <p>We have not set your prices yet. We will do this soon.</p> : (
    <form class="card" method="post" action={`${base}/orders`}><Csrf token={csrf} /><input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label for="no-c">Customer</label><select id="no-c" name="customerId" required>{chosen ? null : <option value="">Choose a customer</option>}{customers.map((c) => <option value={c.customer_id} selected={c.customer_id === chosen}>{c.name}</option>)}</select>
      <p class="muted">The licence is issued in this organisation's legal name.</p>
      <label for="no-o">Licence</label><select id="no-o" name="offer" required><option value="">Choose a licence</option>{prices.map((p) => <option value={`${p.sku}|${p.partnerAmount}`}>{p.name}: {money(p.partnerAmount, currency)} {p.tax}</option>)}</select>
      <div class="row"><div><label for="no-q">Quantity</label><input id="no-q" name="quantity" type="number" min={1} max={Math.max(...prices.map((p) => p.maxQuantity))} value="1" required /></div>
        <div><label for="no-r">Your reference (optional)</label><input id="no-r" name="reference" maxlength={100} /></div></div>
      {account.termsDays ? <fieldset><legend>How do you want to pay?</legend>
        <p><label><input type="radio" name="payment" value="terms" checked={!account.overdue} disabled={account.overdue > 0} /> <span>By invoice, due in {account.termsDays} days. {account.overdue ? 'Not available until your overdue invoice is paid.' : account.creditLimit === null ? 'We issue the licence when it is paid.' : `We issue the licence at once. You can still order for ${money(account.available!, currency)}.`}</span></label></p>
        <p><label><input type="radio" name="payment" value="card" checked={account.overdue > 0} /> <span>By card now. We issue the licence at once.</span></label></p></fieldset>
        : <p>You pay by card on the next page.</p>}
      {account.credit > 0 ? <p>Your credit of {money(account.credit, currency)} is used first.</p> : null}
      <p>You get the invoice. We tell your customer that the licence is ready, but not what you paid.</p>
      <button type="submit">{account.termsDays ? 'Place order' : 'Continue to payment'}</button></form>)}
</>;

const ReturnForm = ({ base, o, csrf }: { base: string; o: OrderView; csrf: string }) => {
  const until = new Date(o.delivered_at!.getTime() + RETURN_DAYS * 86_400_000), late = until.getTime() < Date.now();
  return <details class="card"><summary>Return this order</summary>
    {o.return?.status === 'declined' ? <p>Your last request was declined: {o.return.note}</p> : null}
    <p>{late ? `This order is more than ${RETURN_DAYS} days old, so we check the return first. If we accept it, what you paid becomes account credit${o.payment === 'card' ? ', less the card processing cost' : ''}. Anything unpaid is no longer owed.`
      : `Until ${longDate(until)} you get everything back: ${o.payment === 'card' ? 'to your card' : 'it comes off what you owe, and anything you already paid becomes credit'}.`} The licence for {o.organisation_name} ends.</p>
    {o.moved ? <p><strong>{o.organisation_name} moved this licence, so it must agree first.</strong> We ask it now, and it reads your reason. If it declines or does not answer within {ANSWER_DAYS} days, the licence stays and nothing is refunded.</p> : null}
    <form method="post" action={`${base}/orders/${o.id}/return`}><Csrf token={csrf} /><label for="why">Why is it returned?</label><input id="why" name="reason" required maxlength={500} />
      {o.moved ? null : <p><label><input type="checkbox" name="removed" required /> <span>The licence file and activation key are removed from every computer and server. We cannot switch off an offline licence from here.</span></label></p>}
      <button class="danger" type="submit">{o.moved ? 'Ask the customer' : late ? 'Ask to return it' : 'Return it now'}</button></form></details>;
};

export const OrderPage = ({ base, o, invoiceNo, csrf, supportEmail }: { base: string; o: OrderView; invoiceNo: string | null; csrf: string; supportEmail: string }) => <>
  <p><a href={`${base}/orders`}>← Orders</a></p><h1>{o.product} for {o.organisation_name}</h1>
  <section class="card"><h2>{STATE[o.state]}</h2>
    {o.state === 'to_pay' ? <><p>If you have just paid, this page changes in a moment. Reload it.</p><p><a class="button" href={o.pay_url!}>Pay {money(o.total - o.credit, o.currency)}</a></p></>
      : o.state === 'paying' ? <p>Your bank is still processing the payment. We issue the licence as soon as it arrives.</p>
      : o.state === 'checking' ? <p>We received your payment but could not issue the licence automatically. We will contact you. Do not pay again. Questions: <a href={`mailto:${supportEmail}`}>{supportEmail}</a></p>
      : o.state === 'not_paid' ? <p>You were not charged. <a href={`${base}/orders/new?customer=${o.customer_id}`}>Place the order again</a> when you are ready.</p>
      : o.state === 'invoiced' ? <p>We issue the licence when invoice {invoiceNo} is paid. It is due on {longDate(o.due_at!)}.</p>
      : o.state === 'delivered' ? <p>{o.organisation_name} has the licence. <a href={`${base}/customers/${o.customer_id}`}>Open this customer</a></p> : null}
    {o.owed > 0 && o.state === 'delivered' ? <p class={o.overdue ? 'danger-text' : ''}><strong>{money(o.owed, o.currency)} is {o.overdue ? 'overdue since' : 'due on'} {longDate(o.due_at!)}.</strong></p> : null}
    {o.state === 'to_pay' || o.state === 'not_paid' || (o.state === 'invoiced' && o.owed === o.total - o.credit) ? <form class="inline" method="post" action={`${base}/orders/${o.id}/cancel`}><Csrf token={csrf} /><button class="secondary" type="submit">Cancel order</button></form> : null}
    {o.return?.status === 'done' ? <p>Returned. {outcomeText(o.return, o.currency)}</p> : null}
  </section>
  {o.return?.status === 'customer' ? <section class="card"><h2>Return</h2><p>Waiting for the customer. {o.organisation_name} moved this licence, so it must agree within {ANSWER_DAYS} days. We will email you.</p></section>
    : o.return?.status === 'requested' ? <section class="card"><h2>Return</h2><p>You asked to return this order. We are checking it and will email you. If we accept: {outcomeText(o.return, o.currency)}</p></section>
    : o.state === 'delivered' ? <ReturnForm base={base} o={o} csrf={csrf} /> : null}
  <section class="card"><h2>Details</h2><div class="table-wrap"><table><tbody>
    <tr><th>Published price</th><td>{money(o.list_unit_amount, o.currency)}</td></tr><tr><th>Your discount</th><td>{percent(o.rate_bps)}</td></tr><tr><th>Your price</th><td>{money(o.unit_amount, o.currency)}{o.quantity > 1 ? ` × ${o.quantity}` : ''}</td></tr>
    {o.tax ? <tr><th>{o.tax_label}</th><td>{money(o.tax, o.currency)}</td></tr> : null}<tr><th>Total</th><td><strong>{money(o.total, o.currency)}</strong></td></tr>{o.credit ? <tr><th>From your credit</th><td>{money(o.credit, o.currency)}</td></tr> : null}
    <tr><th>Placed</th><td>{longDate(o.created_at)} by {o.placed_by}</td></tr>{o.reference ? <tr><th>Your reference</th><td>{o.reference}</td></tr> : null}
    {o.licence_ids.length ? <tr><th>Licence</th><td>{o.licence_ids.map((l) => <code>{l} </code>)}</td></tr> : null}
    {o.invoice_id ? <tr><th>Invoice</th><td><a href={`/portal/invoices/${o.invoice_id}.pdf`}>{invoiceNo} (PDF)</a></td></tr> : null}
    <tr><th>Order number</th><td><code>{o.id}</code></td></tr></tbody></table></div></section>
</>;
