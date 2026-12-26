/** @jsxImportSource hono/jsx */
// Reseller orders: the list, the order form and one order.

import { longDate } from '../lib/dates.ts';
import { money } from '../lib/money.ts';
import type { PartnerKind } from '../services/access.ts';
import type { OrderState, OrderView } from '../services/partner-orders.ts';
import { percent, type PartnerPrice } from '../services/partner-rates.ts';
import { Csrf } from './layout.tsx';

const STATE: Record<OrderState, string> = { to_pay: 'Waiting for payment', paying: 'Payment on its way', checking: 'We are checking this order', not_paid: 'Not paid', delivered: 'Delivered', refunded: 'Refunded', part_refunded: 'Partly refunded', disputed: 'Payment disputed', cancelled: 'Cancelled' };

export const OrderTable = ({ orders, base }: { orders: OrderView[]; base?: string }) => orders.length ? <div class="table-wrap"><table><thead><tr><th>Order</th><th>Customer</th><th>Placed</th><th>Total</th><th>Status</th></tr></thead><tbody>
  {orders.map((o) => <tr><td>{base ? <a href={`${base}/orders/${o.id}`}>{o.product}</a> : o.product}{o.quantity > 1 ? ` × ${o.quantity}` : ''}{o.reference ? <><br /><small class="muted">{o.reference}</small></> : null}</td><td>{o.organisation_name}</td>
    <td class="nowrap">{longDate(o.created_at)}</td><td class="nowrap">{money(o.total, o.currency)}</td><td>{STATE[o.state]}</td></tr>)}
</tbody></table></div> : <p>No orders yet.</p>;

export const OrdersPage = ({ base, orders }: { base: string; orders: OrderView[] }) => <>
  <p><a href={base}>← Workspace</a></p><div class="page-head"><h1>Orders</h1><a class="button" href={`${base}/orders/new`}>New order</a></div><OrderTable orders={orders} base={base} /></>;

export const NewOrderPage = ({ base, customers, chosen, currency, prices, idempotencyKey, csrf }: { base: string; customers: { customer_id: string; name: string }[]; chosen: string; kind: PartnerKind; currency: string; prices: PartnerPrice[]; idempotencyKey: string; csrf: string }) => <>
  <p><a href={base}>← Workspace</a></p><h1>New order</h1>
  {!customers.length ? <p>You need a customer first. <a href={base}>Invite one</a>, then order when they accept.</p> : !prices.length ? <p>We have not set your prices yet. We will do this soon.</p> : (
    <form class="card" method="post" action={`${base}/orders`}><Csrf token={csrf} /><input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label for="no-c">Customer</label><select id="no-c" name="customerId" required>{chosen ? null : <option value="">Choose a customer</option>}{customers.map((c) => <option value={c.customer_id} selected={c.customer_id === chosen}>{c.name}</option>)}</select>
      <p class="muted">The licence is issued in this organisation's legal name.</p>
      <label for="no-o">Licence</label><select id="no-o" name="offer" required><option value="">Choose a licence</option>{prices.map((p) => <option value={`${p.sku}|${p.partnerAmount}`}>{p.name}: {money(p.partnerAmount, currency)} {p.tax}</option>)}</select>
      <div class="row"><div><label for="no-q">Quantity</label><input id="no-q" name="quantity" type="number" min={1} max={Math.max(...prices.map((p) => p.maxQuantity))} value="1" required /></div>
        <div><label for="no-r">Your reference (optional)</label><input id="no-r" name="reference" maxlength={100} /></div></div>
      <p>You pay by card on the next page and get the invoice. We tell your customer that the licence is ready, but not what you paid.</p>
      <button type="submit">Continue to payment</button></form>)}
</>;

export const OrderPage = ({ base, o, invoiceNo, csrf, supportEmail }: { base: string; o: OrderView; invoiceNo: string | null; csrf: string; supportEmail: string }) => <>
  <p><a href={`${base}/orders`}>← Orders</a></p><h1>{o.product} for {o.organisation_name}</h1>
  <section class="card"><h2>{STATE[o.state]}</h2>
    {o.state === 'to_pay' ? <><p>If you have just paid, this page changes in a moment. Reload it.</p><p><a class="button" href={o.pay_url!}>Pay {money(o.total, o.currency)}</a></p></>
      : o.state === 'paying' ? <p>Your bank is still processing the payment. We issue the licence as soon as it arrives.</p>
      : o.state === 'checking' ? <p>We received your payment but could not issue the licence automatically. We will contact you. Do not pay again. Questions: <a href={`mailto:${supportEmail}`}>{supportEmail}</a></p>
      : o.state === 'not_paid' ? <p>You were not charged. <a href={`${base}/orders/new?customer=${o.customer_id}`}>Place the order again</a> when you are ready.</p>
      : o.state === 'delivered' ? <p>{o.organisation_name} has the licence. <a href={`${base}/customers/${o.customer_id}`}>Open this customer</a></p> : null}
    {o.state === 'to_pay' || o.state === 'not_paid' ? <form class="inline" method="post" action={`${base}/orders/${o.id}/cancel`}><Csrf token={csrf} /><button class="secondary" type="submit">Cancel order</button></form> : null}
  </section>
  <section class="card"><h2>Details</h2><div class="table-wrap"><table><tbody>
    <tr><th>Published price</th><td>{money(o.list_unit_amount, o.currency)}</td></tr><tr><th>Your discount</th><td>{percent(o.rate_bps)}</td></tr><tr><th>Your price</th><td>{money(o.unit_amount, o.currency)}{o.quantity > 1 ? ` × ${o.quantity}` : ''}</td></tr>
    {o.tax ? <tr><th>{o.tax_label}</th><td>{money(o.tax, o.currency)}</td></tr> : null}<tr><th>Total</th><td><strong>{money(o.total, o.currency)}</strong></td></tr>
    <tr><th>Placed</th><td>{longDate(o.created_at)} by {o.placed_by}</td></tr>{o.reference ? <tr><th>Your reference</th><td>{o.reference}</td></tr> : null}
    {o.licence_ids.length ? <tr><th>Licence</th><td>{o.licence_ids.map((l) => <code>{l} </code>)}</td></tr> : null}
    {o.invoice_id ? <tr><th>Invoice</th><td><a href={`/portal/invoices/${o.invoice_id}.pdf`}>{invoiceNo} (PDF)</a></td></tr> : null}
    <tr><th>Order number</th><td><code>{o.id}</code></td></tr></tbody></table></div></section>
</>;
