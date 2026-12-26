/** @jsxImportSource hono/jsx */
// /portal — customer portal, /store + /checkout — public storefront and checkout status.
// Customer sessions are a separate realm from admin sessions and from machine credentials.
// Every licence/customer access is authorised by membership in that customer, with role checks;
// unauthorised resources return 404 (no enumeration).

import { Hono } from 'hono';
import type { Child } from 'hono/jsx';
import type { Db } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { BILLING, MANAGERS, requireMembership, type Role } from '../services/access.ts';
import type { Actor } from '../services/actor.ts';
import { createBillingPortalSession } from '../services/billing.ts';
import { selectionUrl, storefront } from './storefront.tsx';
import { createCheckout, getCheckoutStatus } from '../services/checkout.ts';
import { addMember, listCustomerEntitlements, removeMember } from '../services/customers.ts';
import { assertCodeShape, beginTotpEnrolment, consumeLoginLink, logout, requestLogin, totpEnrolled, verifyTotpCode } from '../services/human-auth.ts';
import { getInvoice, invoiceNumber, listInvoices, renderInvoicePdf } from '../services/invoices.ts';
import * as licensing from '../services/licensing.ts';
import { listUnits, myInvitations } from '../services/organisations.ts';
import { listUndeliveredOrders } from '../services/orders.ts';
import { OrderCancelled, OrderStatus, Problem } from '../views/storefront.tsx';
import { BillingAction } from '../views/billing.tsx';
import { back, cameFrom, guarded, mfaUrl, page, safeNext } from './portal-page.tsx';
import { partnerUi } from './partner-ui.tsx';
import { partnerWorkspaces } from '../services/workspaces.ts';
import { Csrf, Layout, money } from '../views/layout.tsx';
import { AuthenticatorForm, Invoices, LicenceCard, PendingOrders, People, PrivacyNote, ROLE_TEXT, type PortalDevice, type PortalLicence } from '../views/portal.tsx';
import { type AppEnv, type Ctx, kickEmailDispatch, logError, pdfResponse, toAppError } from './context.ts';
import { buyerHash, clearSessionCookie, csrfGuard, formData, loadSession, setSessionCookie } from './session.ts';

export const portalUi = new Hono<AppEnv>();
portalUi.use('*', csrfGuard('customer'));

portalUi.get('/login', (c) => page(c, 'Sign in', (
  <div class="card"><h1>Customer portal sign-in</h1>
    <p class="muted">Enter your email address. We will email you a single-use sign-in link (no password). New here? The same link creates your account.</p>
    <form method="post" action={safeNext(c.req.query('next')) === '/portal' ? '/portal/login' : `/portal/login?next=${encodeURIComponent(c.req.query('next')!)}`}><Csrf token={c.get('csrf')} /><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required /><button type="submit">Email me a sign-in link</button></form></div>
)));

portalUi.post('/login', async (c) => {
  const f = await formData(c);
  try {
    await requestLogin(c.get('deps').sql, c.get('deps').config, 'customer', f.email ?? '', c.get('ipHash'), c.req.query('next'));
    kickEmailDispatch(c);
  } catch (e) {
    logError(c, e);
  }
  return page(c, 'Check your email', <div class="card"><h1>Check your email</h1><p>A sign-in link is on its way to that address. It expires in 15 minutes and works once. If this is your first sign-in, your account is created when you use the link.</p></div>);
});

portalUi.get('/auth/verify', (c) => page(c, 'Sign in', (
  <div class="card"><h1>Continue signing in</h1><form method="post" action="/portal/auth/verify"><Csrf token={c.get('csrf')} /><input type="hidden" name="token" value={c.req.query('token') ?? ''} /><button type="submit">Sign in</button></form></div>
)));

portalUi.post('/auth/verify', async (c) => {
  const f = await formData(c);
  try {
    const r = await consumeLoginLink(c.get('deps').sql, c.get('deps').config, 'customer', f.token ?? '', c.get('ipHash'));
    setSessionCookie(c, 'customer', r.sessionToken, 12 * 3600);
    return c.redirect(r.state === 'pending_mfa' ? mfaUrl(r.redirect) : r.redirect, 303);
  } catch (e) {
    return page(c, 'Sign-in failed', <p><a href="/portal/login">Request a new link</a></p>, { kind: 'err', text: toAppError(e).message }, 401);
  }
});

portalUi.post('/logout', async (c) => {
  const s = await loadSession(c, 'customer', { pending: true });
  await logout(c.get('deps').sql, c.get('deps').config, 'customer', s?.token);
  clearSessionCookie(c, 'customer');
  return c.redirect('/portal/login', 303);
});

portalUi.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (['/portal/login', '/portal/auth/verify', '/portal/logout'].includes(path)) return next();
  const s = await loadSession(c, 'customer', { pending: true });
  const here = safeNext(path);
  if (!s) return c.redirect(`/portal/login?next=${encodeURIComponent(here)}`, 303);
  if (s.state !== 'active' && path !== '/portal/mfa') return c.redirect(mfaUrl(here), 303);
  const [u] = await c.get('deps').sql<{ email: string; status: string }[]>`SELECT email, status FROM portal_users WHERE id = ${s.subjectId}`;
  if (!u || u.status !== 'active') {
    clearSessionCookie(c, 'customer');
    return c.redirect('/portal/login', 303);
  }
  const actor: Actor = { type: 'customer', id: s.subjectId, label: u.email, requestId: c.get('requestId'), ipHash: c.get('ipHash'), mfaAt: s.mfaAt, partnersOff: !c.get('deps').config.partnersEnabled };
  c.set('actor', actor);
  const { sql, config } = c.get('deps');
  if (config.partnersEnabled && c.req.method === 'GET') c.set('workspaces', { enabled: true, partners: (await partnerWorkspaces(sql, config, actor)).map((w) => ({ partnerId: w.partnerId, name: w.name })) });
  await next();
});

async function mfaPage(c: Ctx, error?: string) {
  const { sql, config } = c.get('deps');
  const s = (await loadSession(c, 'customer', { pending: true }))!;
  const enrolled = await totpEnrolled(sql, 'customer', s.subjectId);
  const setup = enrolled ? null : await beginTotpEnrolment(sql, config, s, { fresh: !error });
  return page(c, enrolled ? 'Authenticator code' : 'Set up an authenticator', <AuthenticatorForm csrf={c.get('csrf')} next={safeNext(c.req.query('next'))} setup={setup} supportEmail={config.supportEmail} />, error ? { kind: 'err', text: error } : null, error ? 401 : 200);
}
portalUi.get('/mfa', (c) => mfaPage(c));
portalUi.post('/mfa', async (c) => {
  const f = await formData(c);
  const s = (await loadSession(c, 'customer', { pending: true }))!;
  try {
    await verifyTotpCode(c.get('deps').sql, c.get('deps').config, s, assertCodeShape(f.code), c.get('ipHash'));
    return c.redirect(safeNext(c.req.query('next')), 303);
  } catch (e) {
    const ae = toAppError(e);
    if (ae.status >= 500) logError(c, e);
    return mfaPage(c, ae.message);
  }
});

async function memberships(db: Db, userId: string, livemode: boolean) {
  return db<{ customer_id: string; role: Role; display_name: string; organisation_name: string | null; kind: string; stripe_customer_id: string | null }[]>`
    SELECT m.customer_id, m.role, c.display_name, c.organisation_name, c.kind, s.stripe_customer_id FROM customer_members m JOIN customers c ON c.id = m.customer_id
    LEFT JOIN stripe_customers s ON s.customer_id = c.id AND s.livemode = ${livemode}
    WHERE m.portal_user_id = ${userId} AND c.status = 'active' ORDER BY c.created_at`;
}

portalUi.get('/', async (c) => {
  const sql = c.get('deps').sql;
  const ms = await memberships(sql, c.get('actor').id!, c.get('deps').stripe.livemode);
  const { config, stripe } = c.get('deps');
  const csrf = c.get('csrf');
  const sections = [];
  const all: PortalLicence[] = [];
  for (const m of ms) {
    const ents = await listCustomerEntitlements(sql, m.customer_id);
    all.push(...ents);
    const devices = await sql<PortalDevice[]>`
      SELECT a.id, a.license_id, a.device_id, a.activated_at, a.last_validated_at FROM activations a JOIN licenses l ON l.id = a.license_id JOIN entitlements e ON e.id = l.entitlement_id
      WHERE e.customer_id = ${m.customer_id} AND a.status = 'active' ORDER BY a.activated_at`;
    const transfer: Record<string, Awaited<ReturnType<typeof licensing.transferStatus>>> = {};
    for (const e of ents) if (e.activation_model === 'device_seats') transfer[e.license_id] = await licensing.transferStatus(sql, e.license_id);
    const manage = MANAGERS.includes(m.role);
    const billing = BILLING.includes(m.role);
    const members = manage ? await sql<{ portal_user_id: string; email: string; role: string }[]>`SELECT m.portal_user_id, u.email, m.role FROM customer_members m JOIN portal_users u ON u.id = m.portal_user_id WHERE m.customer_id = ${m.customer_id} ORDER BY m.role = 'owner' DESC, u.email` : [];
    const invoices = billing ? await listInvoices(sql, m.customer_id) : [];
    // Working licences first; replaced and revoked ones stay findable below them.
    const rank = (e: PortalLicence) => (e.status !== 'active' ? 2 : e.expires_at && new Date(e.expires_at) < new Date() ? 1 : 0);
    // Grouped by who supplied them. Who to ask for help can differ for each licence.
    const suppliers = [...new Map(ents.map((e) => [e.supplied_by, { id: e.supplied_by, name: e.supplier_name}])).values()].sort((x, y) => Number(!!x.id) - Number(!!y.id) || (x.name ?? '').localeCompare(y.name ?? ''));
    const units = config.partnersEnabled ? await listUnits(sql, m.customer_id) : [];
    sections.push(
      <section class="account">
        <div class="page-head"><div><h2>{m.organisation_name ?? m.display_name}</h2><p class="muted">{ROLE_TEXT[m.role]}</p></div>
          {m.stripe_customer_id && billing ? <BillingAction customerId={m.customer_id} csrf={csrf} /> : null}</div>
        {ents.length === 0 ? <p>No licences yet. <a href="/store">Browse software</a>.</p> : null}
        {suppliers.map((s) => <>{suppliers.length > 1 || s.id ? <h3 class="supplier">{s.id ? `Supplied by ${s.name}` : 'Bought directly from RePass Cloud'}</h3> : null}
          {ents.filter((e) => e.supplied_by === s.id).sort((x, y) => rank(x) - rank(y)).map((e) => <LicenceCard e={e} devices={devices.filter((d) => d.license_id === e.license_id)} transfer={transfer[e.license_id]} can={{ download: true, release: manage, keys: manage }} csrf={csrf} supportEmail={e.support_email ?? config.supportEmail} care={suppliers.some((x) => x.id) || !!e.support_by ? { support: e.support_name ?? 'RePass Cloud', email: e.support_email ?? config.supportEmail, renewals: e.renewal_name ?? 'RePass Cloud' } : undefined} units={manage ? units : undefined} />)}</>)}
        <Invoices rows={invoices.map((i) => ({ id: i.id, kind: i.kind, issued_at: i.issued_at, total: money(i.total, i.currency), label: invoiceNumber(config, i.number, i.livemode) }))} />
        {manage ? <People customerId={m.customer_id} members={members} me={c.get('actor').id} csrf={csrf} /> : null}
      </section>,
    );
  }
  const pending = await listUndeliveredOrders(sql, c.get('actor').label, stripe.livemode);
  const invited = (await myInvitations(sql, config, c.get('actor'))).length > 0;
  return page(c, 'My licences', (
    <>
      <h1>My licences</h1>
      {invited ? <section class="card"><h2>A partner sent you an invitation</h2><p><a class="button" href="/portal/invitations">Review it</a></p></section> : null}
      <PendingOrders orders={pending} supportEmail={config.supportEmail} />
      {ms.length === 0 && !pending.length ? <section class="card"><h2>No licences for this email address</h2><p>You are signed in as {c.get('actor').label}. If you bought with a different address, sign out and use that one. Otherwise <a href="/store">browse software</a> or <a href={`mailto:${config.supportEmail}`}>contact support</a>.</p></section> : sections}
      {ms.length ? <PrivacyNote licences={all} supportEmail={config.supportEmail} /> : null}
    </>
  ));
});

portalUi.route('/', partnerUi);

portalUi.get('/licenses/:id/file', guarded(async (c) => {
  const f = await licensing.licenseFileForDownload(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!);
  c.header('Content-Disposition', `attachment; filename="${f.fileName}"`);
  return c.json(f.envelope);
}));

portalUi.post('/licenses/:id/reveal-key', guarded(async (c) => {
  const key = await licensing.revealActivationKey(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!);
  if (!key) return back(c, 'This key can no longer be revealed. Rotate it to get a new key.', 'err');
  return page(c, 'Activation key', <div class="card"><h1>Activation key</h1><p>Shown once — store it safely. Anyone with this key can activate your licence.</p><code class="secret">{key}</code><p><a href={cameFrom(c)}>Back</a></p></div>);
}));

portalUi.post('/licenses/:id/rotate-key', guarded(async (c) => {
  const r = await licensing.rotateActivationKey(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!);
  return page(c, 'New activation key', <div class="card"><h1>New activation key</h1><p>The previous key no longer works. Devices already activated keep working. This key is shown once.</p><code class="secret">{r.activationKey}</code><p><a href={cameFrom(c)}>Back</a></p></div>);
}));

portalUi.post('/activations/:id/release', guarded(async (c) => {
  await licensing.releaseActivation(c.get('deps').sql, c.get('actor'), c.req.param('id')!, 'portal', c.get('deps').config);
  return back(c, 'Device released. An offline device learns about this the next time it renews.');
}));

portalUi.get('/invoices/:file', async (c) => {
  const id = c.req.param('file').replace(/\.pdf$/, '');
  const { sql, config } = c.get('deps');
  try {
    const inv = await getInvoice(sql, id);
    await requireMembership(sql, c.get('actor'), inv.customer_id, BILLING);
    return pdfResponse(renderInvoicePdf(config, inv), `${invoiceNumber(config, inv.number, inv.livemode)}.pdf`);
  } catch {
    return back(c, 'Invoice not found', 'err');
  }
});

portalUi.post('/customers/:id/billing', guarded(async (c) => {
  const url = await createBillingPortalSession(c.get('deps').sql, c.get('deps').config, c.get('deps').stripe, c.get('actor'), c.req.param('id')!);
  return c.redirect(url, 303);
}));

portalUi.post('/customers/:id/members', guarded(async (c, f) => {
  if (!['member', 'billing', 'admin'].includes(f.role ?? '')) throw new AppError('validation_failed', 'Invalid role');
  await addMember(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.email ?? '', f.role as 'member', c.get('deps').config);
  return back(c, 'Access granted. They can sign in with their email address.');
}));

portalUi.post('/customers/:id/members/:userId/remove', guarded(async (c) => {
  await removeMember(c.get('deps').sql, c.get('actor'), c.req.param('id')!, c.req.param('userId')!);
  return back(c, 'Access removed');
}));

// ----------------------------------------------------------------------------------------------
// Public store and checkout status
// ----------------------------------------------------------------------------------------------

export const storeUi = new Hono<AppEnv>();
storeUi.use('*', csrfGuard('customer'));

const pub = (c: Ctx, title: string, body: Child, flash?: { kind: 'ok' | 'err'; text: string } | null, status = 200) =>
  c.html(<Layout title={title} realm="public" flash={flash ?? null}>{body}</Layout>, status as 200);

storeUi.route('/', storefront);

storeUi.post('/checkout', async (c) => {
  const f = await formData(c);
  const { sql, config, stripe } = c.get('deps');
  try {
    // The browser supplies what to buy and who is buying; prices, tax and entitlements are DB-resolved.
    // A signed-in portal user always buys as their own email.
    const session = await loadSession(c, 'customer');
    const me = session ? (await sql<{ email: string }[]>`SELECT email FROM portal_users WHERE id = ${session.subjectId} AND status = 'active'`)[0]?.email : undefined;
    const r = await createCheckout(sql, config, stripe, { type: 'customer', id: null, label: 'storefront', requestId: c.get('requestId'), ipHash: c.get('ipHash') },
      { sku: f.sku, currency: f.currency, quantity: Number(f.quantity || 1), email: me ?? f.email, idempotencyKey: f.idempotencyKey,
        name: f.name || undefined, businessName: f.businessName, country: f.country, businessIdentifier: f.businessIdentifier, partnerCode: f.partnerCode },
      { portalUserId: me ? session!.subjectId : null, buyerHash: await buyerHash(c) });
    if (r.url) return c.redirect(r.url, 303);
    return c.redirect(`/checkout/${r.id}/return`, 303);
  } catch (e) {
    const ae = toAppError(e);
    if (ae.status >= 500) logError(c, e);
    return pub(c, 'Checkout not started', <Problem title="We could not start your order" text={ae.message} again={await selectionUrl(c, { sku: f.sku, currency: f.currency, quantity: Number(f.quantity) }).catch(() => '/store')} />, null, ae.status);
  }
});

// The success redirect is NOT proof of payment: this page only reports server-side state that
// is set by verified Stripe webhooks / reconciliation.
storeUi.get('/checkout/:id/return', async (c) => {
  try {
    const s = await getCheckoutStatus(c.get('deps').sql, c.req.param('id'));
    return pub(c, 'Your order', <OrderStatus order={s} again={await selectionUrl(c, s)} />);
  } catch {
    return pub(c, 'Order not found', <Problem title="We cannot find that order" text="Check the link, or sign in to see licences you have bought." again="/store" />, null, 404);
  }
});

storeUi.get('/checkout/:id/cancelled', async (c) => {
  try {
    const s = await getCheckoutStatus(c.get('deps').sql, c.req.param('id'));
    // Paid in another tab, or already closed: say what is true instead of "nothing was charged".
    if (s.status !== 'open') return c.redirect(`/checkout/${s.id}/return`, 303);
    return pub(c, 'Checkout cancelled', <OrderCancelled order={s} again={await selectionUrl(c, s)} />);
  } catch {
    return pub(c, 'Order not found', <Problem title="We cannot find that order" text="Check the link, or sign in to see licences you have bought." again="/store" />, null, 404);
  }
});
storeUi.get('/checkout/:id/status.json', async (c) => {
  try {
    const s = await getCheckoutStatus(c.get('deps').sql, c.req.param('id'));
    return c.json({ id: s.id, status: s.status });
  } catch {
    return c.json({ error: 'not_found' }, 404);
  }
});
