/** @jsxImportSource hono/jsx */
// The partner side of the portal, and the pages where a customer decides what partners may do.
// The workspace is in the address (/portal/partner/:id) and is checked on every request.

import { Hono } from 'hono';
import { newId } from '../lib/ids.ts';
import { commissionSummary } from '../services/commissions.ts';
import { CommissionCard, CommissionsPage } from '../views/commissions.tsx';
import { endRelationship, moveDuty } from '../services/handover.ts';
import { requirePartnersEnabled } from '../services/access.ts';
import * as grants from '../services/grants.ts';
import { invoiceNumber } from '../services/invoices.ts';
import * as orgs from '../services/organisations.ts';
import { partnerPrices } from '../services/partner-rates.ts';
import { accountSummary } from '../services/partner-accounts.ts';
import { answerReturn, requestReturn } from '../services/partner-returns.ts';
import * as orders from '../services/partner-orders.ts';
import * as partners from '../services/partners.ts';
import * as ws from '../services/workspaces.ts';
import { AccessPage, AgreementPage, ApplyPage, InvitationsPage, PartnerStatusPage, PricesPage, PartnerCustomerPage, PartnerHome } from '../views/partner.tsx';
import { NewOrderPage, OrderPage, OrdersPage } from '../views/partner-orders.tsx';
import type { AppEnv, Ctx } from './context.ts';
import { back, guarded, mfaUrl, page } from './portal-page.tsx';
import { strOrNull } from './session.ts';

export const partnerUi = new Hono<AppEnv>();
const deps = (c: Ctx) => c.get('deps');
const me = (c: Ctx) => c.get('actor');
const freshMfa = (c: Ctx) => !!me(c).mfaAt && Date.now() - me(c).mfaAt!.getTime() < 14 * 60_000;

for (const path of ['/partner/*', '/partner-application', '/access', '/access/*', '/invitations', '/invitations/*', '/licenses/:id/unit'])
  partnerUi.use(path, async (c, next) => (deps(c).config.partnersEnabled ? next() : c.redirect('/portal', 303)));

partnerUi.use('/partner/*', async (c, next) => {
  if (me(c).mfaAt) return next();
  return c.redirect(mfaUrl(c.req.method === 'GET' ? new URL(c.req.url).pathname : '/portal'), 303);
});

const home = () => '/portal';
/** What a partner earned stays payable after it stops, so it stays visible. */
const oldCommission = async (c: Ctx, pid: string, a: { status: string; role: string }) => {
  if (!['suspended', 'terminated'].includes(a.status) || a.role === 'member') return null;
  const s = await commissionSummary(deps(c).sql, deps(c).config, me(c), pid, deps(c).stripe.livemode);
  return s.totals.length ? <CommissionCard s={s} supportEmail={deps(c).config.supportEmail} /> : null;
};
// Nothing in the workspace opens until the partner is active and has accepted the current agreement.
partnerUi.use('/partner/:pid/*', async (c, next) => {
  const pid = c.req.param('pid')!;
  const here = `/portal/partner/${pid}`;
  let a;
  try { a = await partners.partnerAgreement(deps(c).sql, deps(c).config, me(c), pid); } catch { return next(); } // reported as "not found" by the page itself
  if (a.status !== 'approved') return page(c, a.name, <><PartnerStatusPage name={a.name} status={a.status} supportEmail={deps(c).config.supportEmail}
    account={['suspended', 'terminated'].includes(a.status) && a.role !== 'member' ? await accountSummary(deps(c).sql, deps(c).config, me(c), pid, deps(c).stripe.livemode) : null} />{await oldCommission(c, pid, a)}</>);
  if (!a.upToDate && new URL(c.req.url).pathname !== `${here}/agreement`) return c.redirect(`${here}/agreement`, 303);
  return next();
});
partnerUi.get('/partner/:pid/agreement', guarded(async (c) => {
  const a = await partners.partnerAgreement(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!);
  return page(c, a.current?.title ?? 'Agreement', <AgreementPage a={a} partnerId={c.req.param('pid')!} csrf={c.get('csrf')} />);
}, home));
partnerUi.post('/partner/:pid/agreement', guarded(async (c, f) => {
  const here = `/portal/partner/${c.req.param('pid')}`;
  if (f.agree !== 'yes') return back(c, 'Tick the box to accept the agreement.', 'err', `${here}/agreement`);
  await partners.acceptAgreement(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!, f.agreementId ?? '', f.name ?? '');
  return back(c, 'Thank you. Your agreement is recorded.', 'ok', here);
}, (c) => `/portal/partner/${c.req.param('pid')}/agreement`));

partnerUi.get('/partner-application', guarded(async (c) => page(c, 'Become a partner', <ApplyPage organisations={await orgs.managedOrganisations(deps(c).sql, me(c))} csrf={c.get('csrf')} supportEmail={deps(c).config.supportEmail} />), home));
partnerUi.post('/partner-application', guarded(async (c, f) => {
  const r = await partners.applyAsPartner(deps(c).sql, deps(c).config, me(c), f.organisation && f.organisation !== 'new' ? { customerId: f.organisation } : { create: { name: f.name ?? '', country: f.country ?? '', taxId: f.taxId ?? '' } },
    { kind: f.kind, supportEmail: f.supportEmail ?? '', about: f.about ?? '', website: f.website });
  return back(c, 'Application sent. We will email you when we have decided.', 'ok', me(c).mfaAt ? `/portal/partner/${r.partnerId}` : '/portal');
}, () => '/portal/partner-application'));
partnerUi.get('/partner/:pid', guarded(async (c) => {
  const pid = c.req.param('pid')!;
  const { sql, config } = deps(c);
  const w = await ws.openPartnerWorkspace(sql, config, me(c), pid);
  const lists = await ws.partnerCustomers(sql, config, me(c), pid);
  return page(c, w.name, <PartnerHome w={w} {...lists} csrf={c.get('csrf')} />);
}, home));

partnerUi.get('/partner/:pid/customers/:cid', guarded(async (c) => {
  const { sql, config } = deps(c);
  const d = await ws.partnerCustomer(sql, config, me(c), c.req.param('pid')!, c.req.param('cid')!);
  const devices = await sql<{ id: string; license_id: string; device_id: string; activated_at: Date; last_validated_at: Date | null }[]>`
    SELECT a.id, a.license_id, a.device_id, a.activated_at, a.last_validated_at FROM activations a JOIN partner_licence_access x ON x.license_id = a.license_id AND x.partner_id = ${d.workspace.id}
    WHERE x.customer_id = ${c.req.param('cid')!} AND a.status = 'active' ORDER BY a.activated_at`;
  return page(c, d.name, <PartnerCustomerPage d={d} customerId={c.req.param('cid')!} devices={devices} csrf={c.get('csrf')} supportEmail={config.supportEmail} />);
}, home));

partnerUi.get('/partner/:pid/prices', guarded(async (c) => {
  const pid = c.req.param('pid')!;
  return page(c, 'Your prices', <PricesPage partnerId={pid} {...await partnerPrices(deps(c).sql, deps(c).config, me(c), pid)} />);
}, home));

partnerUi.get('/partner/:pid/commissions', guarded(async (c) => {
  const { sql, config, stripe } = deps(c), pid = c.req.param('pid')!;
  const w = await ws.openPartnerWorkspace(sql, config, me(c), pid);
  return page(c, 'Commission', <CommissionsPage base={`/portal/partner/${pid}`} name={w.name} s={await commissionSummary(sql, config, me(c), pid, stripe.livemode)} supportEmail={config.supportEmail} />);
}, (c) => `/portal/partner/${c.req.param('pid')}`));

// --- Orders ------------------------------------------------------------------------------------
const base = (c: Ctx) => `/portal/partner/${c.req.param('pid')}`;
partnerUi.get('/partner/:pid/orders', guarded(async (c) => page(c, 'Orders', <OrdersPage base={base(c)} orders={await orders.listOrders(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!)} account={await accountSummary(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!, deps(c).stripe.livemode)} />), base));
partnerUi.get('/partner/:pid/orders/new', guarded(async (c) => {
  const { sql, config } = deps(c), pid = c.req.param('pid')!;
  const { customers } = await ws.partnerCustomers(sql, config, me(c), pid);
  return page(c, 'New order', <NewOrderPage base={base(c)} customers={customers} chosen={c.req.query('customer') ?? ''} {...await partnerPrices(sql, config, me(c), pid)} account={await accountSummary(sql, config, me(c), pid, deps(c).stripe.livemode)} idempotencyKey={newId('req')} csrf={c.get('csrf')} />);
}, base));
partnerUi.post('/partner/:pid/orders', guarded(async (c, f) => {
  const [sku, unitAmount] = (f.offer ?? '').split('|');
  const r = await orders.placeOrder(deps(c).sql, deps(c).config, deps(c).stripe, me(c), c.req.param('pid')!, { customerId: f.customerId, sku, unitAmount, quantity: f.quantity, reference: f.reference, payment: f.payment || 'card', idempotencyKey: f.idempotencyKey });
  return c.redirect(r.payUrl ?? `${base(c)}/orders/${r.orderId}`, 303);
}, (c) => `${base(c)}/orders/new`));
partnerUi.get('/partner/:pid/orders/:oid', guarded(async (c) => {
  const o = await orders.getOrder(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!, c.req.param('oid')!);
  return page(c, `Order for ${o.organisation_name}`, <OrderPage base={base(c)} o={o} invoiceNo={o.invoice_no === null ? null : invoiceNumber(deps(c).config, o.invoice_no, o.livemode)} csrf={c.get('csrf')} supportEmail={deps(c).config.supportEmail} />);
}, (c) => `${base(c)}/orders`));
partnerUi.post('/partner/:pid/orders/:oid/cancel', guarded(async (c) => {
  await orders.cancelOrder(deps(c).sql, deps(c).config, deps(c).stripe, me(c), c.req.param('pid')!, c.req.param('oid')!);
  return back(c, 'Order cancelled.', 'ok', `${base(c)}/orders/${c.req.param('oid')}`);
}, (c) => `${base(c)}/orders/${c.req.param('oid')}`));
partnerUi.post('/partner/:pid/orders/:oid/return', guarded(async (c, f) => {
  const { sql, config, stripe } = deps(c);
  const r = await requestReturn(sql, config, stripe, me(c), c.req.param('pid')!, c.req.param('oid')!, { reason: f.reason ?? '', removed: f.removed === 'on' });
  return back(c, r.done ? 'Return accepted.' : r.waitsFor === 'customer' ? 'We asked the customer to agree. We will email you when they answer.' : 'Return logged. We will email you when we have checked it.', 'ok', `${base(c)}/orders/${c.req.param('oid')}`);
}, (c) => `${base(c)}/orders/${c.req.param('oid')}`));

partnerUi.post('/partner/:pid/invitations', guarded(async (c, f) => {
  await orgs.inviteCustomer(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!, { email: f.email ?? '', organisationName: f.organisationName ?? '' });
  return back(c, 'Invitation sent. The customer has 14 days to accept.', 'ok', `/portal/partner/${c.req.param('pid')}`);
}));
partnerUi.post('/partner/:pid/invitations/:id/cancel', guarded(async (c) => {
  await orgs.cancelInvitation(deps(c).sql, me(c), c.req.param('pid')!, c.req.param('id')!);
  return back(c, 'Invitation cancelled.', 'ok', `/portal/partner/${c.req.param('pid')}`);
}));
partnerUi.post('/partner/:pid/customers/:cid/access', guarded(async (c, f) => {
  await grants.requestAccess(deps(c).sql, deps(c).config, me(c), c.req.param('pid')!, c.req.param('cid')!, { scope: f.scope, level: f.level, reason: f.reason ?? '' });
  return back(c, 'Request sent. The customer decides what to allow.', 'ok', `/portal/partner/${c.req.param('pid')}/customers/${c.req.param('cid')}`);
}));

// --- The customer's side ---------------------------------------------------------------------

partnerUi.get('/access', guarded(async (c) => {
  const { sql, config } = deps(c);
  requirePartnersEnabled(config);
  const mine = await sql<{ customer_id: string }[]>`
    SELECT m.customer_id FROM customer_members m JOIN customers c ON c.id = m.customer_id WHERE m.portal_user_id = ${me(c).id} AND m.role IN ('owner', 'admin') AND c.status = 'active' AND c.kind = 'organisation' ORDER BY c.created_at`;
  const views = [];
  for (const m of mine) views.push(await ws.accessOverview(sql, me(c), m.customer_id));
  return page(c, 'Partners and access', <AccessPage views={views} csrf={c.get('csrf')} fresh={freshMfa(c)} />);
}, home));

const toAccess = '/portal/access';
partnerUi.post('/access/:cid/units', guarded(async (c, f) => {
  await orgs.createUnit(deps(c).sql, me(c), c.req.param('cid')!, f.name ?? '');
  return back(c, 'Region added. Choose it on each licence.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/:cid/supplied/:rel', guarded(async (c, f) => {
  await grants.setSuppliedAccess(deps(c).sql, me(c), c.req.param('cid')!, c.req.param('rel')!, f.level ?? '');
  return back(c, 'Saved.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/:cid/move', guarded(async (c, f) => {
  const r = await moveDuty(deps(c).sql, deps(c).config, me(c), c.req.param('cid')!, { duty: f.duty, to: f.to ?? '', licenseIds: (f.licenseIds ?? '').split(',').filter(Boolean), reason: f.reason ?? '' });
  return back(c, `Changed for ${r.moved === 1 ? 'one licence' : `${r.moved} licences`}. We emailed everyone involved.`, 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/:cid/returns/:id', guarded(async (c, f) => {
  const r = await answerReturn(deps(c).sql, deps(c).config, me(c), c.req.param('cid')!, c.req.param('id')!, { decision: f.decision, removed: f.removed === 'on' });
  return back(c, r.status === 'done' ? 'Thank you. The licence has ended.' : r.status === 'requested' ? 'Thank you. We check the return next, and email you if the licence ends.' : 'Declined. Your licence keeps working.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/:cid/end/:rel', guarded(async (c, f) => {
  await endRelationship(deps(c).sql, deps(c).config, me(c), { relationshipId: c.req.param('rel')!, customerId: c.req.param('cid')! }, f.reason ?? '');
  return back(c, 'You no longer work together. Your licences keep working.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/partner/:pid/customers/:cid/end', guarded(async (c, f) => {
  const { sql, config } = deps(c);
  const d = await ws.partnerCustomer(sql, config, me(c), c.req.param('pid')!, c.req.param('cid')!);
  await endRelationship(sql, config, me(c), { relationshipId: d.relationship_id, partnerId: c.req.param('pid')! }, f.reason ?? '');
  return back(c, `You no longer work with ${d.name}.`, 'ok', `/portal/partner/${c.req.param('pid')}`);
}));
partnerUi.post('/access/grants/:id/approve', guarded(async (c, f) => {
  const scope = f.scope;
  await grants.approveAccess(deps(c).sql, deps(c).config, me(c), c.req.param('id')!, {
    scope, level: f.level, ...(strOrNull(f.days) ? { days: f.days } : {}),
    ...(scope === 'unit' ? { unitId: f.unitId ?? '' } : scope === 'licence' ? { licenseIds: (f.licenseIds ?? '').split(',').filter(Boolean) } : {}),
  });
  return back(c, 'Access approved. You can end it here at any time.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/grants/:id/reject', guarded(async (c) => {
  await grants.rejectAccess(deps(c).sql, deps(c).config, me(c), c.req.param('id')!);
  return back(c, 'Request declined.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/access/grants/:id/revoke', guarded(async (c) => {
  await grants.revokeAccess(deps(c).sql, deps(c).config, me(c), c.req.param('id')!);
  return back(c, 'Access ended.', 'ok', toAccess);
}, () => toAccess));
partnerUi.post('/licenses/:id/unit', guarded(async (c, f) => {
  await orgs.setLicenceUnit(deps(c).sql, me(c), c.req.param('id')!, strOrNull(f.unitId));
  return back(c, 'Region saved.');
}));

// The emailed link carries a token, but signing in with the invited address proves the same thing, so
// the page lists what was sent to that address and the token never has to survive the sign-in.
partnerUi.get('/invitations', guarded(async (c) => {
  const open = await orgs.myInvitations(deps(c).sql, deps(c).config, me(c));
  const organisations = await orgs.managedOrganisations(deps(c).sql, me(c));
  return page(c, 'Invitations', <InvitationsPage invitations={open} organisations={organisations} who={me(c).label} csrf={c.get('csrf')} />);
}, home));
partnerUi.post('/invitations/:id/accept', guarded(async (c, f) => {
  await orgs.acceptInvitation(deps(c).sql, deps(c).config, me(c), c.req.param('id')!, f.organisation && f.organisation !== 'new' ? { customerId: f.organisation }
    : { create: { name: f.name ?? '', country: f.country ?? '', taxId: f.taxId ?? '' } });
  return back(c, 'Accepted. You can change or end what this partner may do here.', 'ok', toAccess);
}, () => '/portal/invitations'));
partnerUi.post('/invitations/:id/decline', guarded(async (c) => {
  await orgs.declineInvitation(deps(c).sql, deps(c).config, me(c), c.req.param('id')!);
  return back(c, 'Declined.', 'ok', '/portal/invitations');
}, () => '/portal/invitations'));
