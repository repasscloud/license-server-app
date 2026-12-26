/** @jsxImportSource hono/jsx */
// The partner side of the portal, and the pages where a customer decides what partners may do.
// The workspace is in the address (/portal/partner/:id) and is checked on every request.

import { Hono } from 'hono';
import { requirePartnersEnabled } from '../services/access.ts';
import * as grants from '../services/grants.ts';
import * as orgs from '../services/organisations.ts';
import * as ws from '../services/workspaces.ts';
import { AccessPage, InvitationsPage, PartnerCustomerPage, PartnerHome } from '../views/partner.tsx';
import type { AppEnv, Ctx } from './context.ts';
import { back, guarded, mfaUrl, page } from './portal-page.tsx';
import { strOrNull } from './session.ts';

export const partnerUi = new Hono<AppEnv>();
const deps = (c: Ctx) => c.get('deps');
const me = (c: Ctx) => c.get('actor');
const freshMfa = (c: Ctx) => !!me(c).mfaAt && Date.now() - me(c).mfaAt!.getTime() < 14 * 60_000;

for (const path of ['/partner/*', '/access', '/access/*', '/invitations', '/invitations/*', '/licenses/:id/unit'])
  partnerUi.use(path, async (c, next) => (deps(c).config.partnersEnabled ? next() : c.redirect('/portal', 303)));

partnerUi.use('/partner/*', async (c, next) => {
  if (me(c).mfaAt) return next();
  return c.redirect(mfaUrl(c.req.method === 'GET' ? new URL(c.req.url).pathname : '/portal'), 303);
});

const home = () => '/portal';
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
