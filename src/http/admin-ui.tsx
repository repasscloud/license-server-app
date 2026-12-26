/** @jsxImportSource hono/jsx */
// /admin — administrator portal (server-rendered). Uses exactly the same service functions and
// permission checks as the admin REST API. Authentication: email link + TOTP (mandatory);
// high-risk actions require a TOTP step-up within 15 minutes.

import { editionLabel } from '../lib/editions.ts';
import { Hono } from 'hono';
import type { Child } from 'hono/jsx';
import { ALL_PERMISSIONS, HIGH_RISK_SCOPES, type Permission } from '../auth/permissions.ts';
import { ALGORITHMS, isSignatureAlgorithm } from '../crypto/algorithms.ts';
import { AppError } from '../lib/errors.ts';
import { longDate } from '../lib/dates.ts';
import { currencyDigits, moneyInput, parseMoney } from '../lib/money.ts';
import type { Actor } from '../services/actor.ts';
import { getAuditEvent, listAudit } from '../services/audit.ts';
import { listAlerts, resolveAlert } from '../services/alerts.ts';
import * as admins from '../services/admins.ts';
import * as billing from '../services/billing.ts';
import * as catalogue from '../services/catalogue.ts';
import * as catalogueImport from '../services/catalogue-import.ts';
import { getInvoice, invoiceNumber, listInvoices, renderInvoicePdf } from '../services/invoices.ts';
import * as customers from '../services/customers.ts';
import * as email from '../services/email.ts';
import { getLicenseDetail, grantEntitlements, previewOfferLicences, replaceLicense, searchLicenses } from '../services/entitlements.ts';
import { assertCodeShape, beginTotpEnrolment, consumeLoginLink, logout, requestLogin, resetPortalTotp, totpEnrolled, verifyTotpCode } from '../services/human-auth.ts';
import { listJobs, retryDeadJob } from '../services/jobs.ts';
import * as licensing from '../services/licensing.ts';
import { getOrder, listOrders, ORDER_STATUSES } from '../services/orders.ts';
import * as keys from '../services/signing-keys.ts';
import * as stripeSync from '../services/stripe-sync.ts';
import { DetailDialog } from '../views/dialog.tsx';
import { billingLabel, Fact, Facts, Id, limitLabel, termLabel, words } from '../views/console.tsx';
import { Badge, Csrf, fmt, Layout, money } from '../views/layout.tsx';
import { partnerAdmin } from './admin-partners.tsx';
import { type AppEnv, type Ctx, kickEmailDispatch, logError, pdfResponse, toAppError } from './context.ts';
import { bool, clearSessionCookie, csrfGuard, formData, loadSession, numOrNull, setSessionCookie, strOrNull, type RealmSession } from './session.ts';

export const adminUi = new Hono<AppEnv>();
adminUi.use('*', csrfGuard('admin'));

type Page = { title: string; body: Child; flash?: { kind: 'ok' | 'err'; text: string } | null };
const render = (c: Ctx, p: Page, status = 200) =>
  c.html(<Layout title={p.title} realm="admin" who={c.get('actor')?.label ?? null} csrf={c.get('csrf')} can={(need) => can(c, need)} flash={p.flash ?? flashFromQuery(c)}>{p.body}</Layout>, status as 200);

function flashFromQuery(c: Ctx): Page['flash'] {
  const ok = c.req.query('ok');
  const err = c.req.query('err');
  if (ok) return { kind: 'ok', text: ok.slice(0, 300) };
  if (err) return { kind: 'err', text: err.slice(0, 300) };
  return null;
}

/** Same-origin referer path within /admin, for "Go back" links (no javascript: URLs under CSP). */
function safeBack(c: Ctx): string {
  try {
    const r = new URL(c.req.header('referer') ?? '');
    if (r.origin === new URL(c.req.url).origin && r.pathname.startsWith('/admin')) return r.pathname + r.search;
  } catch {
    /* no referer */
  }
  return '/admin';
}

/** Back to a page after an action. When the form was on that page, its filters are kept. */
function back(c: Ctx, path: string, msg: string, kind: 'ok' | 'err' = 'ok') {
  const from = new URL(safeBack(c), 'http://x');
  const keep = new URLSearchParams(!path.includes('?') && from.pathname === path ? from.search : '');
  for (const k of ['ok', 'err', 'after']) keep.delete(k);
  keep.set(kind, msg);
  return c.redirect(`${path}${path.includes('?') ? '&' : '?'}${keep.toString().replaceAll('+', '%20')}`, 303);
}
const can = (c: Ctx, p: string) => c.get('actor')?.permissions?.has(p) ?? false;

/** Run a mutation; on error re-render a truthful error page (step-up hint when relevant). */
function action(fn: (c: Ctx, f: Record<string, string>) => Promise<Response>) {
  return async (c: Ctx) => {
    try {
      return await fn(c, await formData(c));
    } catch (e) {
      const ae = toAppError(e);
      if (ae.status >= 500) logError(c, e);
      const stepUp = ae.code === 'forbidden' && /step-up/.test(ae.message);
      const details = Array.isArray(ae.details) ? (ae.details as Array<{ path?: string; message: string }>).map((d) => `${d.path ? d.path + ': ' : ''}${d.message}`).join('; ') : '';
      return render(c, {
        title: 'Action failed',
        flash: { kind: 'err', text: `${ae.message}${details ? ` — ${details}` : ''}` },
        body: <div class="card">{stepUp ? <p><a class="button" href={`/admin/step-up?next=${encodeURIComponent(c.req.header('referer') ? new URL(c.req.header('referer')!).pathname : '/admin')}`}>Verify with authenticator</a></p> : null}<p><a href={safeBack(c)}>Go back</a> · <a href="/admin">Overview</a></p></div>,
      }, ae.status);
    }
  };
}

// --------------------------------------------------------------------------------------------
// Authentication (public within /admin)
// --------------------------------------------------------------------------------------------

adminUi.get('/login', (c) => render(c, {
  title: 'Administrator sign-in',
  body: (
    <div class="card">
      <h1>Administrator sign-in</h1>
      <p class="muted">We email a single-use sign-in link. You will then need the code from your authenticator app.</p>
      <form method="post" action="/admin/login">
        <Csrf token={c.get('csrf')} />
        <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required />
        <button type="submit">Email me a sign-in link</button>
      </form>
    </div>
  ),
}));

adminUi.post('/login', async (c) => {
  const f = await formData(c);
  const { sql, config } = c.get('deps');
  try {
    await requestLogin(sql, config, 'admin', f.email ?? '', c.get('ipHash'), c.req.query('next'));
    kickEmailDispatch(c);
  } catch (e) {
    logError(c, e);
  }
  return render(c, { title: 'Check your email', body: <div class="card"><h1>Check your email</h1><p>If that address belongs to an administrator, a sign-in link is on its way. It expires in 15 minutes.</p></div> });
});

// GET shows a confirmation button (so email link scanners cannot consume the token).
adminUi.get('/auth/verify', (c) => render(c, {
  title: 'Continue sign-in',
  body: <div class="card"><h1>Continue sign-in</h1><form method="post" action="/admin/auth/verify"><Csrf token={c.get('csrf')} /><input type="hidden" name="token" value={c.req.query('token') ?? ''} /><button type="submit">Continue</button></form></div>,
}));

adminUi.post('/auth/verify', async (c) => {
  const f = await formData(c);
  try {
    const r = await consumeLoginLink(c.get('deps').sql, c.get('deps').config, 'admin', f.token ?? '', c.get('ipHash'));
    setSessionCookie(c, 'admin', r.sessionToken, 8 * 3600);
    return c.redirect('/admin/mfa', 303);
  } catch (e) {
    return render(c, { title: 'Sign-in failed', flash: { kind: 'err', text: toAppError(e).message }, body: <p><a href="/admin/login">Request a new link</a></p> }, 401);
  }
});

/** What each page needs, matching the admin API. Changes are checked again by the services. */
const READS: ReadonlyArray<readonly [string, Permission]> = [
  ['/admin/products', 'products:read'], ['/admin/majors', 'products:read'], ['/admin/offers', 'products:read'], ['/admin/catalogue', 'products:read'],
  ['/admin/orders', 'checkouts:read'], ['/admin/customers', 'customers:read'], ['/admin/invoices', 'customers:read'], ['/admin/partners', 'partners:read'], ['/admin/licenses', 'licenses:read'],
  ['/admin/billing', 'webhooks:read'], ['/admin/email', 'email:read'], ['/admin/keys', 'signing_keys:read_public'], ['/admin/audit', 'audit:read'],
];

async function pending(c: Ctx): Promise<RealmSession | null> {
  const s = await loadSession(c, 'admin');
  return s;
}

adminUi.get('/mfa', async (c) => {
  const s = await pending(c);
  if (!s) return c.redirect('/admin/login', 303);
  const { sql, config } = c.get('deps');
  const enrolled = await totpEnrolled(sql, 'admin', s.subjectId);
  let enrol: { otpauthUri: string; secretBase32: string } | null = null;
  if (!enrolled) enrol = await beginTotpEnrolment(sql, config, s);
  return render(c, {
    title: 'Authenticator code',
    body: (
      <div class="card">
        <h1>{enrolled ? 'Enter your authenticator code' : 'Set up your authenticator'}</h1>
        {enrol ? (
          <div>
            <p>Add this account to an authenticator app (TOTP, 6 digits, 30 seconds), then enter the current code. Keep this secret private.</p>
            <p>Setup key: <code class="secret">{enrol.secretBase32}</code></p>
            <details><summary>otpauth URI</summary><code>{enrol.otpauthUri}</code></details>
          </div>
        ) : null}
        <form method="post" action="/admin/mfa">
          <Csrf token={c.get('csrf')} />
          <label for="code">6-digit code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required />
          <button type="submit">Verify</button>
        </form>
      </div>
    ),
  });
});

adminUi.post('/mfa', async (c) => {
  const s = await pending(c);
  if (!s) return c.redirect('/admin/login', 303);
  const f = await formData(c);
  try {
    await verifyTotpCode(c.get('deps').sql, c.get('deps').config, s, assertCodeShape(f.code), c.get('ipHash'));
    return c.redirect(f.next && f.next.startsWith('/admin') ? f.next : '/admin', 303);
  } catch (e) {
    return back(c, '/admin/mfa', toAppError(e).message, 'err');
  }
});

adminUi.post('/logout', async (c) => {
  const s = await loadSession(c, 'admin');
  await logout(c.get('deps').sql, c.get('deps').config, 'admin', s?.token);
  clearSessionCookie(c, 'admin');
  return c.redirect('/admin/login', 303);
});

// Everything below requires an active (MFA-complete) admin session.
adminUi.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (['/admin/login', '/admin/auth/verify', '/admin/mfa', '/admin/logout'].includes(path)) return next();
  const s = await loadSession(c, 'admin');
  if (!s) return c.redirect(`/admin/login?next=${encodeURIComponent(path)}`, 303);
  if (s.state !== 'active') return c.redirect('/admin/mfa', 303);
  const actor = await admins.adminActor(c.get('deps').sql, s.subjectId, { mfaAt: s.mfaAt, requestId: c.get('requestId'), ipHash: c.get('ipHash') });
  if (!actor) {
    clearSessionCookie(c, 'admin');
    return c.redirect('/admin/login', 303);
  }
  c.set('actor', actor);
  c.set('sessionToken', s.token);
  const need = c.req.method === 'GET' ? READS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`))?.[1] : undefined;
  if (need && !can(c, need)) {
    return render(c, { title: 'No access', body: <div class="card"><h1>You do not have access to this page</h1><p>It needs the permission <code>{need}</code>. Ask an administrator who manages access to change your role.</p><p><a class="button" href="/admin">Overview</a></p></div> }, 403);
  }
  await next();
});

adminUi.get('/step-up', (c) => render(c, {
  title: 'Verify it is you',
  body: <div class="card"><h1>Verify with your authenticator</h1><p class="muted">High-risk actions require a code from the last 15 minutes.</p>
    <form method="post" action="/admin/step-up"><Csrf token={c.get('csrf')} /><input type="hidden" name="next" value={c.req.query('next') ?? '/admin'} />
      <label for="code">6-digit code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required /><button type="submit">Verify</button></form></div>,
}));
adminUi.post('/step-up', action(async (c, f) => {
  const s = await loadSession(c, 'admin');
  await verifyTotpCode(c.get('deps').sql, c.get('deps').config, s!, assertCodeShape(f.code), c.get('ipHash'));
  return back(c, f.next?.startsWith('/admin') ? f.next : '/admin', 'Verified. You can retry the action now.');
}));

// --------------------------------------------------------------------------------------------
// Overview
// --------------------------------------------------------------------------------------------

adminUi.get('/', async (c) => {
  const sql = c.get('deps').sql;
  const count = async (need: Permission, q: () => PromiseLike<ReadonlyArray<{ n: number }>>) => (can(c, need) ? (await q())[0]!.n : null);
  // Problems first, each linking to where it is fixed; then totals.
  const attention = [
    { n: await count('checkouts:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM checkouts WHERE status = 'needs_review' AND refunded_at IS NULL`), text: 'paid orders waiting for a decision', one: 'paid order waiting for a decision', href: '/admin/orders?status=needs_review' },
    { n: await count('licenses:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM entitlements WHERE review_required AND status = 'active'`), text: 'licences flagged for review after a refund or dispute', one: 'licence flagged for review after a refund or dispute', href: '/admin/licenses?status=review' },
    { n: await count('email:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM email_outbox WHERE status IN ('dead', 'uncertain')`), text: 'emails not delivered', one: 'email not delivered', href: '/admin/email?status=dead' },
    { n: await count('webhooks:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM stripe_events WHERE status IN ('failed', 'dead')`), text: 'Stripe events not processed', one: 'Stripe event not processed', href: '/admin/billing?events=failed' },
    { n: await count('webhooks:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox_jobs WHERE status = 'dead'`), text: 'background jobs that gave up', one: 'background job that gave up', href: '/admin/billing?jobs=dead' },
    { n: await count('products:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM stripe_product_mappings WHERE sync_state = 'failed' AND livemode = ${c.get('deps').stripe.livemode}`), text: 'offers with a Stripe product problem', one: 'offer with a Stripe product problem', href: '/admin/billing' },
  ].filter((x) => x.n);
  const totals = [
    { n: await count('customers:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM customers`), text: 'Customers', href: '/admin/customers' },
    { n: await count('licenses:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM entitlements WHERE status = 'active'`), text: 'Active licences', href: '/admin/licenses?status=active' },
    { n: await count('activations:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM activations WHERE status = 'active'`), text: 'Activated devices', href: '/admin/licenses' },
    { n: await count('products:read', () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM offers WHERE status = 'active'`), text: 'Offers on sale', href: '/admin/offers' },
  ].filter((x) => x.n !== null);
  const { config } = c.get('deps');
  const missing = config.missingSecrets();
  const alerts = can(c, 'webhooks:read') ? await listAlerts(sql) : [];
  const recent: ReadonlyArray<Awaited<ReturnType<typeof listAudit>>[number]> = can(c, 'audit:read') ? await listAudit(sql, { limit: 15 }) : [];
  return render(c, {
    title: 'Overview',
    body: (
      <>
        <h1>Overview</h1>
        {missing.length ? <div class="flash err" role="alert">Missing configuration (features fail closed): {missing.join(', ')}</div> : null}
        {config.environment === 'production' && config.stripeMode === 'test' ? <div class="flash err" role="status">Stripe is in test mode: the store is closed to the public and no real payment can be taken.</div> : null}
        {alerts.length ? <><h2>Action needed</h2>
          {alerts.map((a) => <div class="card"><h3>{a.summary} {a.livemode ? null : <Badge v="test" />}</h3><p>{a.action}</p>
            <p class="muted"><code>{a.subject_id}</code> · {fmt(a.created_at)}{a.due_at ? <> · <strong>respond before {fmt(a.due_at)}</strong></> : null}</p>
            {can(c, 'webhooks:reconcile') ? <form method="post" action={`/admin/alerts/${a.id}/resolve`}><Csrf token={c.get('csrf')} />
              <div class="row"><div><label for={`res-${a.id}`}>What was done</label><input id={`res-${a.id}`} name="resolution" required minlength={3} maxlength={500} /></div><button class="secondary" type="submit">Mark resolved</button></div></form> : null}</div>)}</> : null}
        {attention.length ? <><h2>Needs attention</h2><ul class="attention">{attention.map((x) => <li><a href={x.href}><strong>{x.n}</strong> {x.n === 1 ? x.one : x.text}</a></li>)}</ul></> : alerts.length ? null : <p>Nothing needs attention.</p>}
        <div class="grid">{totals.map((x) => <a class="card stat" href={x.href}><span class="muted">{x.text}</span><b>{x.n}</b></a>)}</div>
        <p class="muted">Mail transport: <b>{c.get('deps').config.mailTransport}</b> · Stripe mode: <b>{c.get('deps').stripe.livemode ? 'live' : 'test'}</b> · Environment: <b>{c.get('deps').config.environment}</b></p>
        {recent.length ? <><h2>Recent activity</h2><AuditTable rows={recent} /></> : null}
      </>
    ),
  });
});

adminUi.post('/alerts/:id/resolve', action(async (c, f) => {
  await resolveAlert(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.resolution);
  return back(c, '/admin', 'Alert resolved');
}));

type AuditRow = Awaited<ReturnType<typeof listAudit>>[number];
const AuditTable = ({ rows }: { rows: ReadonlyArray<AuditRow> }) => <>
  <div class="table-wrap audit-wrap"><table class="audit-table"><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Resource</th><th>Outcome</th><th>Details</th></tr></thead><tbody>
    {rows.map(r => <tr><td class="nowrap">{fmt(r.occurred_at)}</td><td>{words(r.actor_type)}</td><td title={r.action}>{words(r.action)}</td><td>{r.resource_type ? words(r.resource_type) : '—'}</td><td><Badge v={r.outcome} /></td><td><a class="table-action" href={`/admin/audit/${r.id}`} data-dialog-open={`audit-${r.id}`}>View event</a></td></tr>)}
  </tbody></table></div>
  {rows.map(r => <DetailDialog id={`audit-${r.id}`} title={`Audit event ${r.id}`} copyId={`audit-data-${r.id}`}><pre class="detail-json" id={`audit-data-${r.id}`}>{JSON.stringify(r, null, 2)}</pre></DetailDialog>)}
</>;

// --------------------------------------------------------------------------------------------
// Products, majors, releases, edition policies
// --------------------------------------------------------------------------------------------

adminUi.get('/products', async (c) => {
  const rows = await catalogue.listProducts(c.get('deps').sql, { search: c.req.query('q'), limit: 200 });
  return render(c, {
    title: 'Products',
    body: (
      <>
        <h1>Products</h1>
        {importButton(c)}
        <div class="table-wrap"><table><thead><tr><th>Product id</th><th>Name</th><th>Status</th><th>Visibility</th><th>Majors</th></tr></thead><tbody>
          {rows.map((p) => <tr><td><a href={`/admin/products/${p.id}`}><code>{p.slug}</code></a></td><td>{p.name}</td><td><Badge v={p.status} /></td><td>{p.visibility}</td><td>{p.majors}</td></tr>)}
        </tbody></table></div>
        {can(c, 'products:write') ? (
          <div class="card"><h2>New product</h2>
            <form method="post" action="/admin/products"><Csrf token={c.get('csrf')} />
              <div class="row"><div><label for="slug">Product id (immutable wire productId)</label><input id="slug" name="slug" pattern="[a-z0-9][a-z0-9_.-]{0,63}" required /></div>
                <div><label for="name">Name</label><input id="name" name="name" required /></div></div>
              <label for="imageUrl">Product image or logo URL</label><input id="imageUrl" name="imageUrl" placeholder="https://example.com/logo.png or /assets/logo.svg" /><p class="muted">Use an HTTP(S) URL or a path on this site beginning with /.</p>
              <label for="description">Description</label><textarea id="description" name="description"></textarea>
              <label for="visibility">Visibility</label><select id="visibility" name="visibility"><option>public</option><option>private</option></select>
              <button type="submit">Create product (draft)</button>
            </form></div>
        ) : null}
      </>
    ),
  });
});

adminUi.post('/products', action(async (c, f) => {
  const p = await catalogue.createProduct(c.get('deps').sql, c.get('actor'), { slug: f.slug, name: f.name, description: f.description ?? '', imageUrl: strOrNull(f.imageUrl), visibility: f.visibility });
  return back(c, `/admin/products/${p.id}`, 'Product created');
}));

adminUi.get('/products/:id', async (c) => {
  const sql = c.get('deps').sql;
  const p = await catalogue.getProduct(sql, c.req.param('id'));
  return render(c, {
    title: p.name,
    body: (
      <>
        <h1>{p.name} <code>{p.slug}</code> <Badge v={p.status} /></h1>
        {can(c, 'products:write') ? (
          <div class="card"><form method="post" action={`/admin/products/${p.id}`}><Csrf token={c.get('csrf')} />
            <div class="row"><div><label for="name">Name</label><input id="name" name="name" value={p.name} /></div>
              <div><label for="status">Status</label><select id="status" name="status">{['draft', 'active', 'retired'].map((s) => <option selected={s === p.status}>{s}</option>)}</select></div>
              <div><label for="visibility">Visibility</label><select id="visibility" name="visibility">{['public', 'private'].map((s) => <option selected={s === p.visibility}>{s}</option>)}</select></div></div>
            <label for="imageUrl">Product image or logo URL</label><input id="imageUrl" name="imageUrl" value={p.image_url ?? ''} placeholder="https://example.com/logo.png or /assets/logo.svg" /><p class="muted">Use an HTTP(S) URL or a path on this site beginning with /. The storefront uses this artwork.</p>
            <label for="description">Description</label><textarea id="description" name="description">{p.description}</textarea>
            <button type="submit">Save</button></form></div>
        ) : null}
        <h2>Major versions</h2>
        <div class="table-wrap"><table><thead><tr><th>Major</th><th>Protocol</th><th>Status</th><th>Default transfers</th><th>Key in email</th></tr></thead><tbody>
          {p.majors.map((m) => <tr><td><a href={`/admin/majors/${m.id}`}>v{m.major_version}</a></td><td><code>{m.protocol_id}</code></td><td><Badge v={m.status} /></td><td>{m.default_transfer_allowance}</td><td>{m.activation_key_email ? 'yes' : 'portal only'}</td></tr>)}
        </tbody></table></div>
        {can(c, 'products:write') ? (
          <div class="card"><h2>New major version</h2><form method="post" action="/admin/majors"><Csrf token={c.get('csrf')} /><input type="hidden" name="productId" value={p.id} />
            <div class="row"><div><label for="majorVersion">Major</label><input id="majorVersion" name="majorVersion" type="number" min="0" required /></div>
              <div><label for="protocolId">Wire protocol</label><select id="protocolId" name="protocolId"><option value="repass-v1">repass-v1 (desktop apps, devices)</option><option value="repass-seats-v1">repass-seats-v1 (self-hosted servers, concurrent users)</option></select></div>
              <div><label for="defaultTransferAllowance">Default transfers / 365 days</label><input id="defaultTransferAllowance" name="defaultTransferAllowance" type="number" min="0" value="3" /></div></div>
            <label><input type="checkbox" name="activationKeyEmail" checked /> Include activation keys in purchase email</label>
            <button type="submit">Create major (draft)</button></form></div>
        ) : null}
      </>
    ),
  });
});

adminUi.post('/products/:id', action(async (c, f) => {
  await catalogue.updateProduct(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { name: f.name, description: f.description, imageUrl: strOrNull(f.imageUrl), status: f.status, visibility: f.visibility });
  return back(c, `/admin/products/${c.req.param('id')}`, 'Saved');
}));

adminUi.post('/majors', action(async (c, f) => {
  const m = await catalogue.createMajor(c.get('deps').sql, c.get('actor'), { productId: f.productId, majorVersion: Number(f.majorVersion), protocolId: f.protocolId, defaultTransferAllowance: Number(f.defaultTransferAllowance ?? 3), activationKeyEmail: bool(f.activationKeyEmail) });
  return back(c, `/admin/majors/${m.id}`, 'Major created');
}));

adminUi.get('/majors/:id', async (c) => {
  const sql = c.get('deps').sql;
  const m = await catalogue.getMajor(sql, c.req.param('id'));
  const editions = await sql<{ id: string; name: string }[]>`SELECT id, name FROM edition_definitions ORDER BY id`;
  const compat = await keys.listCompatibilities(sql, { productMajorId: m.id });
  const w = can(c, 'products:write');
  return render(c, {
    title: `${m.product_name} v${m.major_version}`,
    body: (
      <>
        <h1><a href={`/admin/products/${m.product_id}`}>{m.product_name}</a> v{m.major_version} <Badge v={m.status} /></h1>
        <p class="muted">Protocol <code>{m.protocol_id}</code></p>
        {w ? (<div class="card"><form method="post" action={`/admin/majors/${m.id}`}><Csrf token={c.get('csrf')} />
          <div class="row"><div><label for="status">Status</label><select id="status" name="status">{['draft', 'active', 'sales_closed', 'retired'].map((s) => <option selected={s === m.status}>{s}</option>)}</select></div>
            <div><label for="dta">Default transfers</label><input id="dta" name="defaultTransferAllowance" type="number" min="0" value={String(m.default_transfer_allowance)} /></div></div>
          <label><input type="checkbox" name="activationKeyEmail" checked={m.activation_key_email} /> Include activation keys in purchase email</label>
          <label for="ins">Install instructions (portal and purchase email)</label><textarea id="ins" name="installInstructions" maxlength={2000}>{m.install_instructions}</textarea>
          <label for="lfn">Licence file name</label><input id="lfn" name="licenceFileNameTemplate" required maxlength={200} value={m.licence_file_name_template} /><p class="muted">Placeholders: {'{product}'}, {'{major}'}, {'{edition}'}, {'{licenseId}'}.</p>
          <button type="submit">Save major</button></form></div>) : null}
        <h2>Releases</h2>
        <div class="table-wrap"><table><thead><tr><th>Version</th><th>Status</th><th>Minimum supported</th><th>Shipped</th></tr></thead><tbody>
          {m.releases.map((r) => <tr><td><code>{r.version}</code></td><td><Badge v={r.status} /></td><td>{r.is_minimum_supported ? 'yes' : ''}</td><td>{fmt(r.shipped_at)}</td></tr>)}
        </tbody></table></div>
        {w ? (<details class="card"><summary>Add or update a release</summary><form method="post" action={`/admin/majors/${m.id}/releases`}><Csrf token={c.get('csrf')} />
          <div class="row"><div><label for="version">Version</label><input id="version" name="version" placeholder={`${m.major_version}.1.0`} required /></div>
            <div><label for="rstatus">Status</label><select id="rstatus" name="status"><option>planned</option><option>shipped</option><option>withdrawn</option></select></div></div>
          <label><input type="checkbox" name="isMinimumSupported" /> Minimum supported release (key eligibility depends on it)</label>
          <button type="submit">Save release</button></form></details>) : null}
        <h2>Edition policies</h2>
        <div class="table-wrap"><table><thead><tr><th>Edition</th><th>Display</th><th>Activation</th><th>Ownership</th><th>Transfers</th><th>Cert lifetime</th><th>Offline</th><th>Status</th></tr></thead><tbody>
          {m.editions.map((e) => <tr><td><code>{e.wire_id}</code></td><td>{e.display_name}</td><td>{e.activation_model}</td><td>{e.ownership}</td><td>{e.transfer_allowance ?? 'default'}</td><td>{e.certificate_lifetime_seconds ?? 'none'}</td><td>{e.offline_policy}</td><td><Badge v={e.status} /></td></tr>)}
        </tbody></table></div>
        {w ? (<details class="card"><summary>Add or update an edition policy</summary><form method="post" action={`/admin/majors/${m.id}/editions`}><Csrf token={c.get('csrf')} />
          <div class="row"><div><label for="editionId">Edition label</label><select id="editionId" name="editionId">{editions.map((e) => <option value={e.id}>{e.name}</option>)}</select></div>
            <div><label for="displayName">Display name</label><input id="displayName" name="displayName" required /></div>
            <div><label for="activationModel">Activation model</label><select id="activationModel" name="activationModel"><option value="none">none (provision only)</option><option value="device_seats">device seats</option><option value="concurrent_users">concurrent users (server)</option></select></div>
            <div><label for="ownership">Ownership</label><select id="ownership" name="ownership"><option>individual</option><option>organisation</option><option>institution</option></select></div></div>
          <div class="row"><div><label for="transferAllowance">Transfers / 365 days (blank = major default)</label><input id="transferAllowance" name="transferAllowance" type="number" min="0" /></div>
            <div><label for="cert">Certificate lifetime seconds (blank = none)</label><input id="cert" name="certificateLifetimeSeconds" type="number" min="3600" /></div>
            <div><label for="offlinePolicy">Offline policy</label><select id="offlinePolicy" name="offlinePolicy"><option>indefinite</option><option>periodic_check</option></select></div></div>
          <p class="muted">Combinations the major's wire protocol cannot express are rejected (ADR-0001).</p>
          <button type="submit">Save edition policy</button></form></details>) : null}
        <h2>Signing-key trust</h2>
        <KeyCompatTable rows={compat} />
        <p><a href="/admin/keys">Manage signing keys</a></p>
      </>
    ),
  });
});

adminUi.post('/majors/:id', action(async (c, f) => {
  await catalogue.updateMajor(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { status: f.status, defaultTransferAllowance: Number(f.defaultTransferAllowance), activationKeyEmail: bool(f.activationKeyEmail),
    installInstructions: (f.installInstructions ?? '').replace(/\r\n/g, '\n'), licenceFileNameTemplate: f.licenceFileNameTemplate });
  return back(c, `/admin/majors/${c.req.param('id')}`, 'Saved');
}));
adminUi.post('/majors/:id/releases', action(async (c, f) => {
  await catalogue.upsertRelease(c.get('deps').sql, c.get('actor'), { productMajorId: c.req.param('id'), version: f.version, status: f.status, isMinimumSupported: bool(f.isMinimumSupported) });
  return back(c, `/admin/majors/${c.req.param('id')}`, 'Release saved');
}));
adminUi.post('/majors/:id/editions', action(async (c, f) => {
  await catalogue.upsertEditionPolicy(c.get('deps').sql, c.get('actor'), {
    productMajorId: c.req.param('id'), editionId: f.editionId, displayName: f.displayName, activationModel: f.activationModel, ownership: f.ownership,
    transferAllowance: numOrNull(f.transferAllowance), certificateLifetimeSeconds: numOrNull(f.certificateLifetimeSeconds), offlinePolicy: f.offlinePolicy,
  });
  return back(c, `/admin/majors/${c.req.param('id')}`, 'Edition policy saved');
}));

const KeyCompatTable = ({ rows }: { rows: keys.CompatibilityView[] }) => (
  <div class="table-wrap"><table><thead><tr><th>Key</th><th>Algorithm</th><th>Product</th><th>Trusted since</th><th>Until</th><th>Eligible</th><th>Effective</th></tr></thead><tbody>
    {rows.map((r) => <tr><td><code>{r.keyId}</code></td><td>{r.algorithm}</td><td>{r.productSlug} v{r.majorVersion}</td><td>{r.trustedSinceVersion}</td><td>{r.trustedUntilVersion ?? '—'}</td><td>{r.eligible ? 'yes' : 'no'}</td>
      <td>{r.effectiveEligible ? <Badge v="active" /> : <span class="muted">{r.blockedReason ?? 'not eligible'}</span>}</td></tr>)}
  </tbody></table></div>
);

// --------------------------------------------------------------------------------------------
// Offers and prices
// --------------------------------------------------------------------------------------------

adminUi.get('/offers', async (c) => {
  const sql = c.get('deps').sql;
  const rows = await catalogue.listOffers(sql, { limit: 200 });
  const policies = await sql<{ id: string; label: string }[]>`
    SELECT ep.id, p.slug || ' v' || m.major_version || ' — ' || ep.display_name || ' (' || ep.activation_model || ')' AS label
    FROM product_edition_policies ep JOIN product_majors m ON m.id = ep.product_major_id JOIN products p ON p.id = m.product_id WHERE ep.status = 'active' ORDER BY 2`;
  const compRow = (i: number) => (
    <fieldset class="card"><legend>Component {i + 1}{i > 0 ? ' (optional, bundles)' : ''}</legend>
      <div class="row"><div><label for={`ep${i}`}>Product edition</label><select id={`ep${i}`} name={`c${i}_editionPolicyId`}>{i > 0 ? <option value="">— none —</option> : null}{policies.map((p) => <option value={p.id}>{p.label}</option>)}</select></div>
        <div><label for={`tt${i}`}>Term</label><select id={`tt${i}`} name={`c${i}_termType`}><option>perpetual</option><option>subscription</option><option>fixed_term</option></select></div>
        <div><label for={`ti${i}`}>Fixed-term length</label><div class="row"><input id={`ti${i}`} name={`c${i}_termIntervalCount`} type="number" min="1" placeholder="count" /><select name={`c${i}_termInterval`}><option value="">—</option><option>day</option><option>week</option><option>month</option><option>year</option></select></div></div></div>
      <div class="row"><div><label for={`s${i}`}>Seats per unit (device editions)</label><input id={`s${i}`} name={`c${i}_seatsPerUnit`} type="number" min="1" /></div>
        <div><label for={`cu${i}`}>Users at once per unit (server editions)</label><input id={`cu${i}`} name={`c${i}_concurrentUsersPerUnit`} type="number" min="1" /></div>
        <div><label><input type="checkbox" name={`c${i}_unlimitedUsers`} /> Unlimited users</label><label><input type="checkbox" name={`c${i}_quantityScalesSeats`} /> Quantity multiplies seats or users</label></div>
        <div><label for={`tr${i}`}>Trial days (subscriptions)</label><input id={`tr${i}`} name={`c${i}_trialDays`} type="number" min="1" /></div>
        <div><label for={`g${i}`}>Grace days</label><input id={`g${i}`} name={`c${i}_graceDays`} type="number" min="0" max="90" value="0" /></div></div>
      <div class="row"><div><label for={`ra${i}`}>On full refund</label><select id={`ra${i}`} name={`c${i}_refundAction`}><option>revoke</option><option>review</option><option>none</option></select></div>
        <div><label for={`da${i}`}>On dispute</label><select id={`da${i}`} name={`c${i}_disputeAction`}><option>review</option><option>revoke</option><option>none</option></select></div></div>
    </fieldset>
  );
  return render(c, {
    title: 'Offers',
    body: (
      <>
        <h1>Offers</h1>
        {importButton(c)}
        <div class="table-wrap"><table><thead><tr><th>Offer</th><th>Sold as</th><th>Status</th><th>Licences</th><th>Priced currencies</th></tr></thead><tbody>
          {rows.map((o) => <tr><td><a href={`/admin/offers/${o.id}`}>{o.name}</a><br /><code>{o.sku}</code></td><td>{billingLabel(o.billing)}{o.kind === 'bundle' ? ', bundle' : ''}</td><td><Badge v={o.status} /></td><td>{o.components}</td><td>{o.active_prices} of {catalogue.STORE_CURRENCIES.length}</td></tr>)}
        </tbody></table></div>
        {can(c, 'products:write') ? (
          <details class="card"><summary>New offer</summary>
            <form method="post" action="/admin/offers"><Csrf token={c.get('csrf')} />
              <div class="row"><div><label for="sku">SKU</label><input id="sku" name="sku" pattern="[A-Za-z0-9_.-]{1,100}" required /></div><div><label for="oname">Name</label><input id="oname" name="name" required /></div>
                <div><label for="billing">Billing</label><select id="billing" name="billing"><option value="one_time">one-time</option><option value="recurring">recurring (subscription)</option><option value="free">free registration</option></select></div></div>
              <div class="row"><div><label for="maxQuantity">Max quantity</label><input id="maxQuantity" name="maxQuantity" type="number" min="1" value="1" /></div>
                <div><label for="customerKind">Customer kind</label><select id="customerKind" name="customerKind"><option>any</option><option>individual</option><option>organisation</option></select></div>
                <div><label for="ovis">Visibility</label><select id="ovis" name="visibility"><option>public</option><option>private</option></select></div></div>
              <div class="row"><label><input type="checkbox" name="allowPromotionCodes" checked /> Allow promotion codes</label><label><input type="checkbox" name="automaticTax" /> Stripe Tax (automatic tax)</label><label><input type="checkbox" name="taxIdCollection" /> Collect tax IDs</label></div>
              <label for="org-details">Organisation details at checkout</label><select id="org-details" name="organisationDetails"><option value="auto">From edition ownership</option><option value="required">Require business name and country</option><option value="none">Personal details only (individual editions)</option></select>
              <label for="odesc">Description</label><textarea id="odesc" name="description"></textarea>
              {[0, 1, 2].map(compRow)}
              <button type="submit">Create offer (draft)</button>
            </form></details>
        ) : null}
      </>
    ),
  });
});

adminUi.post('/offers', action(async (c, f) => {
  const components = [0, 1, 2].filter((i) => f[`c${i}_editionPolicyId`]).map((i) => ({
    editionPolicyId: f[`c${i}_editionPolicyId`], termType: f[`c${i}_termType`], termInterval: strOrNull(f[`c${i}_termInterval`]), termIntervalCount: numOrNull(f[`c${i}_termIntervalCount`]),
    seatsPerUnit: numOrNull(f[`c${i}_seatsPerUnit`]), concurrentUsersPerUnit: numOrNull(f[`c${i}_concurrentUsersPerUnit`]), unlimitedUsers: bool(f[`c${i}_unlimitedUsers`]), quantityScalesSeats: bool(f[`c${i}_quantityScalesSeats`]), trialDays: numOrNull(f[`c${i}_trialDays`]),
    graceDays: Number(f[`c${i}_graceDays`] || 0), refundAction: f[`c${i}_refundAction`], disputeAction: f[`c${i}_disputeAction`],
  }));
  const o = await catalogue.createOffer(c.get('deps').sql, c.get('actor'), {
    sku: f.sku, name: f.name, description: f.description ?? '', kind: components.length > 1 ? 'bundle' : 'single', billing: f.billing, visibility: f.visibility,
    maxQuantity: Number(f.maxQuantity || 1), customerKind: f.customerKind, organisationDetails: f.organisationDetails, allowPromotionCodes: bool(f.allowPromotionCodes), automaticTax: bool(f.automaticTax), taxIdCollection: bool(f.taxIdCollection), components,
  });
  return back(c, `/admin/offers/${(o as unknown as { id: string }).id}`, 'Offer created as draft. Link its Stripe product, set prices in every currency, then activate.');
}));

adminUi.get('/offers/:id', async (c) => {
  const o = (await catalogue.getOffer(c.get('deps').sql, c.req.param('id'))) as unknown as Record<string, unknown> & { id: string; sku: string; name: string; status: string; billing: string; kind: string; components: Record<string, unknown>[]; prices: Record<string, unknown>[]; stripeProducts: Record<string, unknown>[]; stripeProduct: Record<string, unknown> | null };
  o.stripeProduct = o.stripeProducts.find((m) => m.livemode === c.get('deps').stripe.livemode) ?? null;
  const w = can(c, 'prices:write');
  const preview = await previewOfferLicences(c.get('deps').sql, o.id);
  return render(c, {
    title: o.name,
    body: (
      <>
        <h1>{o.name} <Badge v={o.status} /></h1>
        <Facts><Fact label="SKU"><Id v={o.sku} label="SKU" /></Fact><Fact label="Sold as">{billingLabel(o.billing)}{o.kind === 'bundle' ? ', bundle' : ''}</Fact>
          <Fact label="Stripe product">{o.stripeProduct?.stripe_product_id ? <><Id v={String(o.stripeProduct.stripe_product_id)} label="Stripe product ID" /> {String(o.stripeProduct.synced_name ?? '')} <Badge v={String(o.stripeProduct.sync_state)} /></> : 'Not linked'}</Fact></Facts>
        {o.status !== 'archived' && !o.stripeProduct?.stripe_product_id ? <p class="muted">No Stripe product linked yet: link the one the Stripe script created (prod_…), or one is created from this offer at its first checkout.{o.stripeProduct?.last_error ? ` Last attempt failed: ${String(o.stripeProduct.last_error)}` : ''}</p> : null}
        {o.stripeProduct?.stripe_product_id && o.stripeProduct.sync_state === 'failed' ? <div class="flash err" role="alert">Stripe product problem: {String(o.stripeProduct.last_error ?? 'unknown')}</div> : null}
        {can(c, 'products:write') && o.status !== 'archived' ? (
          <form class="card" method="post" action={`/admin/offers/${o.id}/stripe-product`}><Csrf token={c.get('csrf')} />
            <label for="spid">Stripe product ID</label>
            <div class="row"><input id="spid" name="stripeProductId" required pattern="prod_[A-Za-z0-9]+" placeholder="prod_…" value={String(o.stripeProduct?.stripe_product_id ?? '')} />
              <button type="submit">{o.stripeProduct?.stripe_product_id ? 'Relink' : 'Link'} Stripe product</button></div>
            <p class="muted">Normally the product is created in Stripe first (name, description, image) and linked here or by the CSV import. Prices stay in this database and are sent to Checkout against this product; the server never renames Stripe products.</p>
          </form>
        ) : null}
        {can(c, 'products:write') ? (
          <div class="card">
            {['active', 'archived', 'draft'].filter((s) => s !== o.status).map((s) => (
              <form class="inline" method="post" action={`/admin/offers/${o.id}/status`}><Csrf token={c.get('csrf')} /><input type="hidden" name="status" value={s} /><button class={s === 'archived' ? 'danger' : ''} type="submit">{s === 'active' ? 'Activate (publish)' : s === 'archived' ? 'Archive' : 'Back to draft'}</button></form>
            ))}
            {can(c, 'stripe:sync') ? <form class="inline" method="post" action={`/admin/offers/${o.id}/sync`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Verify Stripe product</button></form> : null}
          </div>
        ) : null}
        {can(c, 'products:write') ? <section class="card"><h2>Storefront details</h2><form method="post" action={`/admin/offers/${o.id}`}><Csrf token={c.get('csrf')} />
          <label for="offer-name">Licence option name</label><input id="offer-name" name="name" value={String(o.name)} required />
          <label for="offer-description">Description</label><textarea id="offer-description" name="description">{String(o.description)}</textarea>
          <label for="org-details">Organisation details at checkout</label><select id="org-details" name="organisationDetails">{[['auto', 'From edition ownership'], ['required', 'Require business name and country'], ['none', 'Personal details only (individual editions)']].map(([value, label]) => <option value={value} selected={value === o.organisation_details}>{label}</option>)}</select>
          <p class="muted">Organisation and institution editions always require business name and country. Personal editions normally ask for name and email only.</p><button type="submit">Save storefront details</button>
        </form></section> : null}
        <h2>Licences in this offer</h2>
        <div class="table-wrap"><table><thead><tr><th>Product</th><th>Edition</th><th>Term</th><th>Limit per unit</th><th>Qty multiplies</th><th>Trial</th><th>Grace</th><th>Refund</th><th>Dispute</th></tr></thead><tbody>
          {o.components.map((x) => <tr><td>{String(x.product_slug)} v{String(x.major_version)} <span class="muted">({String(x.protocol_id)})</span></td><td>{String(x.edition_name)}</td><td>{termLabel(String(x.term_type))}{x.term_interval ? `, ${x.term_interval_count} ${x.term_interval}${x.term_interval_count === 1 ? '' : 's'}` : ''}</td><td>{x.unlimited_users ? 'Unlimited users' : x.concurrent_users_per_unit ? `${x.concurrent_users_per_unit} users` : x.seats_per_unit ? `${x.seats_per_unit} devices` : '—'}</td><td>{x.quantity_scales_seats ? 'yes' : 'no'}</td><td>{String(x.trial_days ?? '—')}</td><td>{String(x.grace_days)}</td><td>{String(x.refund_action)}</td><td>{String(x.dispute_action)}</td></tr>)}
        </tbody></table></div>
        <h2>What the licence will say</h2>
        {preview.map((p) => p.claims ? <details class="card"><summary>{String(p.claims.productId)} {String(p.claims.edition)} <span class="muted">({p.protocolId}, for a quantity of 1)</span></summary><p class="muted">Example names, IDs and dates. Everything else is what a buyer receives.</p><pre>{JSON.stringify(p.claims, null, 2)}</pre></details>
          : <div class="flash err" role="alert">This component cannot be sold: {p.problems.join('; ')}</div>)}
        <h2>Prices</h2>
        {o.status !== 'archived' ? (() => { const have = new Set(o.prices.filter((p) => p.status === 'active').map((p) => String(p.currency))); const missing = catalogue.STORE_CURRENCIES.filter((cur) => !have.has(cur));
          return missing.length ? <div class="flash err" role="alert">Not sellable: no active price in {missing.join(', ').toUpperCase()}. Every store currency needs a price before the offer is shown in the store.</div> : null; })() : null}
        <div class="table-wrap"><table><thead><tr><th>Amount</th><th>Charged</th><th>Tax</th><th>Status</th><th></th></tr></thead><tbody>
          {o.prices.map((p) => <tr title={String(p.id)}><td class="nowrap">{money(Number(p.unit_amount), String(p.currency))}</td><td>{p.recurring_interval ? `Every ${p.recurring_interval_count === 1 ? '' : `${p.recurring_interval_count} `}${p.recurring_interval}${p.recurring_interval_count === 1 ? '' : 's'}` : 'Once'}</td><td>{p.tax_rate_bps ? `${String(p.tax_label)} ${Number(p.tax_rate_bps) / 100}%, added` : 'None'}</td><td><Badge v={String(p.status)} /></td>
            <td>{w && p.status === 'draft' ? <form class="inline" method="post" action={`/admin/prices/${p.id}/activate`}><Csrf token={c.get('csrf')} /><button type="submit">Activate</button></form> : null}
              {w && p.status !== 'archived' ? <form class="inline" method="post" action={`/admin/prices/${p.id}/archive`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Archive</button></form> : null}</td></tr>)}
        </tbody></table></div>
        {w ? (
          <details class="card" open={o.prices.length === 0}><summary>Set prices (all currencies)</summary><form method="post" action={`/admin/offers/${o.id}/prices`}><Csrf token={c.get('csrf')} />
            {o.billing === 'recurring' ? <div class="row"><div><label for="ri">Billing interval</label><div class="row"><input id="ri" name="recurringIntervalCount" type="number" min="1" value="1" /><select name="recurringInterval"><option>year</option><option>month</option><option>week</option><option>day</option></select></div></div></div> : null}
            <div class="table-wrap"><table><thead><tr><th>Currency</th><th>Amount before tax</th><th>Tax % added on top</th><th>Tax label</th></tr></thead><tbody>
              {catalogue.STORE_CURRENCIES.map((cur) => {
                const cur0 = o.prices.find((p) => p.status === 'active' && p.currency === cur);
                return <tr><td>{cur.toUpperCase()}</td><td><input name={`price_${cur}`} aria-label={`Amount in ${cur.toUpperCase()}`} inputmode="decimal" required value={cur0 ? moneyInput(Number(cur0.unit_amount), cur) : ''} placeholder={currencyDigits(cur) ? '2499.00' : '249900'} /></td>
                  <td><input name={`tax_${cur}`} aria-label={`Tax % for ${cur.toUpperCase()}`} type="number" min="0.01" max="100" step="0.01" value={cur0?.tax_rate_bps ? String(Number(cur0.tax_rate_bps) / 100) : ''} /></td>
                  <td><input name={`taxlabel_${cur}`} aria-label={`Tax label for ${cur.toUpperCase()}`} maxlength={50} value={cur0?.tax_label ? String(cur0.tax_label) : ''} placeholder={cur === 'aud' ? 'GST' : ''} /></td></tr>;
              })}
            </tbody></table></div>
            <p class="muted">Every currency is required, in normal amounts such as 2499.00 (yen has no decimals). Saving puts the changed currencies on sale at once. Existing purchases and subscriptions keep what they paid. Tax is added at checkout (100 + GST 10% = 110).</p>
            <button type="submit">Save prices</button></form></details>
        ) : null}
      </>
    ),
  });
});

adminUi.post('/offers/:id', action(async (c, f) => {
  await catalogue.updateOffer(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { name: f.name, description: f.description, organisationDetails: f.organisationDetails });
  return back(c, `/admin/offers/${c.req.param('id')}`, 'Storefront details saved');
}));

adminUi.post('/offers/:id/status', action(async (c, f) => {
  await catalogue.setOfferStatus(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.status as 'active', c.get('deps').stripe.livemode);
  return back(c, `/admin/offers/${c.req.param('id')}`, `Offer ${f.status}`);
}));
adminUi.post('/offers/:id/sync', action(async (c) => {
  if (!c.get('actor').permissions?.has('stripe:sync')) throw new AppError('forbidden', 'Missing permission stripe:sync');
  await stripeSync.syncOffer(c.get('deps').sql, c.get('deps').stripe, c.req.param('id')!, c.get('actor'));
  return back(c, `/admin/offers/${c.req.param('id')}`, 'Stripe product verified');
}));
// --- catalogue CSV import (same services as /api/admin/v1/catalogue/imports) -----------------
const IMPORTS = '/admin/catalogue/imports';
const canImport = (c: Ctx) => can(c, 'products:write') && can(c, 'prices:write');
const importButton = (c: Ctx) => (canImport(c) ? <p><a class="button" href={IMPORTS}>Import CSV</a></p> : null);
const lines = (xs: string[], cls = '') => (xs.length ? <ul class={cls}>{xs.map((x) => <li>{x}</li>)}</ul> : null);

adminUi.get('/catalogue/imports', async (c) => {
  if (!can(c, 'products:read')) throw new AppError('forbidden', 'Missing permission products:read');
  const rows = await catalogueImport.listImports(c.get('deps').sql, { limit: 50 });
  return render(c, {
    title: 'Catalogue imports',
    body: (
      <>
        <h1>Import products from the catalogue CSV</h1>
        <p class="muted">Upload the same <code>products.csv</code> the Stripe script uses. Rows with <code>_ls:import</code> = yes become offers (with their product,
          major and edition when those do not exist yet); every other row is skipped. You get a preview first: nothing in the licence server or Stripe changes until you confirm.
          Differences between the CSV, the licence server and Stripe are reported as errors for you to resolve; the import never overwrites either side.
          Columns: <code>stripe-catalogue/README-LICENSE-SERVER.md</code>.</p>
        {canImport(c) ? (
          <form class="card" method="post" action={IMPORTS} enctype="multipart/form-data"><Csrf token={c.get('csrf')} />
            <label for="csvfile">CSV file</label><input id="csvfile" name="file" type="file" accept=".csv,text/csv" required />
            <button type="submit">Upload and preview</button>
          </form>
        ) : null}
        <h2>Recent imports</h2>
        <div class="table-wrap"><table><thead><tr><th>Uploaded</th><th>File</th><th>By</th><th>Status</th><th>Stripe</th><th>Create</th><th>Link</th><th>Update</th><th>Unchanged</th><th>Errors</th></tr></thead><tbody>
          {rows.map((r) => <tr><td><a href={`${IMPORTS}/${r.id}`}>{fmt(r.createdAt)}</a></td><td>{r.fileName ?? '—'}</td><td>{r.createdBy}</td><td><Badge v={r.status} /></td><td>{r.stripeMode}</td>
            <td>{r.summary.create}</td><td>{r.summary.link}</td><td>{r.summary.update}</td><td>{r.summary.unchanged}</td><td>{r.summary.errors + r.summary.entityErrors}</td></tr>)}
        </tbody></table></div>
      </>
    ),
  });
});

adminUi.post('/catalogue/imports', action(async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File) || file.size === 0) throw new AppError('invalid_request', 'Choose the CSV file to upload');
  const imp = await catalogueImport.previewImport(c.get('deps').sql, c.get('deps').stripe, c.get('actor'), { csv: await file.text(), fileName: file.name });
  return c.redirect(`${IMPORTS}/${imp.id}`, 303);
}));

adminUi.get('/catalogue/imports/:id', async (c) => {
  if (!can(c, 'products:read')) throw new AppError('forbidden', 'Missing permission products:read');
  const imp = await catalogueImport.getImport(c.get('deps').sql, c.req.param('id'));
  const { plan, result, summary } = imp;
  const resultByLine = new Map((result?.rows ?? []).map((r) => [r.line, r]));
  const resultByEntity = new Map((result?.entities ?? []).map((e) => [e.key, e]));
  const pending = imp.status === 'previewed';
  const todo = summary.create + summary.link + summary.update + summary.entitiesToCreate;
  return render(c, {
    title: 'Catalogue import',
    body: (
      <>
        <h1>Catalogue import <Badge v={imp.status} /></h1>
        <p class="muted">{imp.fileName ?? 'CSV'} · uploaded {fmt(imp.createdAt)} by {imp.createdBy} · Stripe {imp.stripeMode} mode
          {imp.appliedAt ? <> · applied {fmt(imp.appliedAt)} by {imp.appliedBy}</> : null} · sha256 <code>{imp.csvSha256.slice(0, 12)}…</code></p>
        <p class={summary.errors + summary.entityErrors ? 'flash err' : 'flash ok'} role="status">
          {summary.selected} row(s) to import, {summary.skipped} skipped · {summary.create} create, {summary.link} link, {summary.update} update, {summary.unchanged} unchanged,
          {' '}{summary.errors} rejected · {summary.entitiesToCreate} product/major/edition to create, {summary.entityErrors} with errors</p>
        {pending ? <p class="muted">Preview only: nothing has changed yet.</p> : null}
        {plan.entities.length ? (
          <>
            <h2>Products, majors and editions</h2>
            <div class="table-wrap"><table><thead><tr><th>What</th><th>Lines</th><th>Plan</th><th>Details</th>{result ? <th>Result</th> : null}</tr></thead><tbody>
              {plan.entities.map((e) => {
                const r = resultByEntity.get(e.key);
                return <tr><td>{e.label}</td><td>{e.lines.join(', ')}</td><td><Badge v={e.action} /></td><td>{lines(e.changes)}{lines(e.errors, 'err')}</td>
                  {result ? <td>{r ? <><Badge v={r.outcome} /> {r.error ?? ''}</> : '—'}</td> : null}</tr>;
              })}
            </tbody></table></div>
          </>
        ) : null}
        <h2>Offers (one per CSV row)</h2>
        <div class="table-wrap"><table><thead><tr><th>Line</th><th>SKU</th><th>Name</th><th>Stripe product</th><th>Plan</th><th>Changes</th><th>Notes</th>{result ? <th>Result</th> : null}</tr></thead><tbody>
          {plan.rows.map((x) => {
            const r = resultByLine.get(x.line);
            const offerId = r?.offerId ?? x.offerId;
            return <tr><td>{x.line}</td><td>{offerId ? <a href={`/admin/offers/${offerId}`}><code>{x.sku}</code></a> : <code>{x.sku || '—'}</code>}</td><td>{x.name}</td>
              <td>{x.stripeProductId ? <code>{x.stripeProductId}</code> : '—'}</td><td><Badge v={x.action} /></td><td>{lines(x.changes) ?? '—'}</td>
              <td>{lines(x.errors, 'err')}{lines(x.warnings, 'muted')}</td>
              {result ? <td>{r ? <><Badge v={r.outcome} />{lines(r.error ? [r.error] : [], 'err')}</> : '—'}</td> : null}</tr>;
          })}
        </tbody></table></div>
        {pending && canImport(c) ? (
          <form class="card" method="post" action={`${IMPORTS}/${imp.id}/apply`}><Csrf token={c.get('csrf')} />
            <p>{todo ? `Apply the ${todo} change(s) listed above as ${c.get('actor')?.label ?? 'you'}.` : 'Nothing to change: applying only records that the catalogue matches this file.'}
              {summary.errors + summary.entityErrors ? ' Rejected rows are not applied; fix them and upload the CSV again.' : ''}
              {' '}If the catalogue or Stripe changed since this preview, nothing is applied and you will see the updated preview.</p>
            <button type="submit">Confirm and apply</button>
          </form>
        ) : null}
        <p><a href={IMPORTS}>All imports</a></p>
      </>
    ),
  });
});

adminUi.post('/catalogue/imports/:id/apply', action(async (c) => {
  const id = c.req.param('id')!;
  try {
    const imp = await catalogueImport.applyImport(c.get('deps').sql, c.get('deps').stripe, c.get('actor'), id);
    const n = imp.result!.counts;
    return back(c, `${IMPORTS}/${id}`, `Import applied: ${n.applied} offer(s) changed, ${n.entitiesCreated} product/major/edition created, ${n.unchanged} unchanged, ${n.errors + n.partial} not applied`, n.errors + n.partial ? 'err' : 'ok');
  } catch (e) {
    const ae = toAppError(e);
    if (ae.code === 'conflict') return back(c, `${IMPORTS}/${id}`, ae.message, 'err');
    throw e;
  }
}));

adminUi.post('/offers/:id/stripe-product', action(async (c, f) => {
  const r = await stripeSync.linkStripeProduct(c.get('deps').sql, c.get('deps').stripe, c.get('actor'), c.req.param('id')!, { stripeProductId: f.stripeProductId });
  return back(c, `/admin/offers/${r.offerId}`, `Linked Stripe product ${r.stripeProductId} (${r.stripeProductName})`);
}));
const typedAmount = (text: string | undefined, currency: string): number => {
  const n = parseMoney(text ?? '', currency);
  if (n === null) throw new AppError('validation_failed', `Enter the ${currency.toUpperCase()} amount as a number, for example ${currencyDigits(currency) ? '2499.00' : '249900'}`);
  return n;
};
adminUi.post('/offers/:id/prices', action(async (c, f) => {
  const offerId = c.req.param('id')!;
  const { sql } = c.get('deps');
  const offer = await catalogue.getOffer(sql, offerId);
  const interval = strOrNull(f.recurringInterval);
  const intervalCount = interval ? (numOrNull(f.recurringIntervalCount) ?? 1) : null;
  // Only currencies whose amount, tax or interval changed get a new version.
  const prices = catalogue.STORE_CURRENCIES.map((cur) => ({ currency: cur, unitAmount: typedAmount(f[`price_${cur}`], cur), taxRatePercent: numOrNull(f[`tax_${cur}`]), taxLabel: strOrNull(f[`taxlabel_${cur}`]) }))
    .filter((p) => {
      const cur0 = offer.prices.find((x) => x.status === 'active' && x.currency === p.currency);
      return !cur0 || Number(cur0.unit_amount) !== p.unitAmount || (cur0.tax_rate_bps === null ? null : Number(cur0.tax_rate_bps) / 100) !== p.taxRatePercent
        || (cur0.tax_label ?? null) !== p.taxLabel || (cur0.recurring_interval ?? null) !== interval || (cur0.recurring_interval_count ?? null) !== intervalCount;
    });
  if (!prices.length) return back(c, `/admin/offers/${offerId}`, 'No price changes');
  const r = await catalogue.createPriceSet(sql, c.get('actor'), offerId, { recurringInterval: interval, recurringIntervalCount: intervalCount, prices, activate: true });
  return back(c, `/admin/offers/${offerId}`, `Saved ${prices.length} price(s)${r.missingCurrencies.length ? `; still missing ${r.missingCurrencies.join(', ').toUpperCase()}` : '; all currencies priced'}`);
}));
adminUi.post('/prices/:id/activate', action(async (c) => {
  const p = await catalogue.activatePriceVersion(c.get('deps').sql, c.get('actor'), c.req.param('id')!);
  return back(c, `/admin/offers/${p.offer_id}`, 'Price activated');
}));
adminUi.post('/prices/:id/archive', action(async (c) => {
  const p = await catalogue.archivePriceVersion(c.get('deps').sql, c.get('actor'), c.req.param('id')!);
  return back(c, `/admin/offers/${p.offer_id}`, 'Price archived');
}));

// --------------------------------------------------------------------------------------------
// Orders: support looks here first, by the reference the buyer was shown
// --------------------------------------------------------------------------------------------

adminUi.get('/orders', async (c) => {
  const rows = await listOrders(c.get('deps').sql, { q: c.req.query('q'), status: c.req.query('status') || undefined, limit: 100 });
  return render(c, {
    title: 'Orders',
    body: (
      <>
        <h1>Orders</h1>
        <form method="get" action="/admin/orders" class="filters"><div class="wide"><label for="q">Order reference, email, licence ID or Stripe ID</label><input id="q" name="q" type="search" value={c.req.query('q') ?? ''} /></div>
          <div><label for="st">Status</label><select id="st" name="status"><option value="">Any</option>{ORDER_STATUSES.map((s) => <option value={s} selected={s === c.req.query('status')}>{words(s)}</option>)}</select></div><button type="submit">Search</button></form>
        <div class="table-wrap"><table><thead><tr><th>Order</th><th>Buyer</th><th>Before tax</th><th>Status</th><th>Placed</th></tr></thead><tbody>
          {rows.map((o) => <tr><td><a href={`/admin/orders/${o.id}`}>{o.offer_name}</a>{o.quantity > 1 ? ` × ${o.quantity}` : ''}<br /><Id v={o.id} label="order reference" /></td><td>{o.email}</td><td class="nowrap">{money(o.expected_subtotal, o.currency)}</td>
            <td><Badge v={o.status} />{o.livemode ? null : <Badge v="test" />}</td><td class="nowrap">{fmt(o.created_at)}</td></tr>)}
        </tbody></table></div>
        {rows.length === 100 ? <p class="muted">Showing the newest 100. Search to narrow them down.</p> : null}
      </>
    ),
  });
});

adminUi.get('/orders/:id', action(async (c) => {
  const o = await getOrder(c.get('deps').sql, c.req.param('id')!);
  const { config } = c.get('deps');
  return render(c, {
    title: `Order ${o.id}`,
    body: (
      <>
        <div class="page-head"><div><h1>{o.offer_name}{o.quantity > 1 ? ` × ${o.quantity}` : ''} <Badge v={o.status} /></h1><p>Ordered by {o.email} on {fmt(o.created_at)}</p></div></div>
        <section class="card"><h2>Where it got to</h2>
          <ol class="progress">{o.steps.map((s) => <li><b>{s.label}</b><span class={`badge ${{ done: 'ok', waiting: 'warn', problem: 'bad', stopped: 'warn' }[s.state]}`}>{s.state}</span><span>{s.detail}</span></li>)}</ol>
          <Facts>
            <Fact label="Reference"><Id v={o.id} label="order reference" /></Fact>
            <Fact label="Before tax">{money(o.expected_subtotal, o.currency)}</Fact>
            <Fact label="Customer">{o.customer_id && can(c, 'customers:read') ? <a href={`/admin/customers/${o.customer_id}`}>Open customer</a> : 'Not created yet'}</Fact>
            <Fact label="Stripe checkout">{o.stripe_checkout_session_id ? <Id v={o.stripe_checkout_session_id} label="Stripe checkout ID" /> : 'None'}{o.livemode ? null : ' (test)'}</Fact>
          </Facts></section>
        {o.alerts.length ? <><h2>Alerts</h2>{o.alerts.map((a) => <div class="card"><p><strong>{a.summary}</strong></p><p>{a.resolved_at ? `Resolved ${fmt(a.resolved_at)}: ${a.resolution}` : a.action}</p></div>)}</> : null}
        <h2>Licences</h2>
        <div class="table-wrap"><table><thead><tr><th>Licence</th><th>Signed</th><th>Status</th></tr></thead><tbody>
          {o.licences.map((l) => <tr><td>{can(c, 'licenses:read') ? <a href={`/admin/licenses/${l.license_id}`}>{l.product_name} {editionLabel(l.edition_name)}</a> : <>{l.product_name} {editionLabel(l.edition_name)}</>}<br /><Id v={l.license_id} label="licence ID" /></td><td class="nowrap">{fmt(l.current_issued_at)}</td><td><Badge v={l.status} />{l.review_required ? <Badge v="review" /> : null}</td></tr>)}
        </tbody></table></div>
        <h2>Emails</h2>
        <div class="table-wrap"><table><thead><tr><th>Email</th><th>Status</th><th>Queued</th><th>Sent</th><th>Problem</th></tr></thead><tbody>
          {o.emails.map((e) => <tr><td>{words(e.template_key)}</td><td><Badge v={e.status} /></td><td class="nowrap">{fmt(e.created_at)}</td><td class="nowrap">{fmt(e.sent_at)}</td><td>{e.last_error ?? ''}</td></tr>)}
        </tbody></table></div>
        <h2>Invoices and refunds</h2>
        <div class="table-wrap"><table><thead><tr><th>Document</th><th>Type</th><th>Total</th><th>Issued</th></tr></thead><tbody>
          {o.invoices.map((i) => <tr><td>{can(c, 'customers:read') ? <a href={`/admin/invoices/${i.id}.pdf`}>{invoiceNumber(config, i.number, i.livemode)}</a> : invoiceNumber(config, i.number, i.livemode)}</td><td>{words(i.kind)}</td><td class="nowrap">{money(i.total, i.currency)}</td><td class="nowrap">{fmt(i.issued_at)}</td></tr>)}
        </tbody></table></div>
        <h2>Stripe events</h2>
        <div class="table-wrap"><table><thead><tr><th>Event</th><th>Status</th><th>Received</th><th>Result</th></tr></thead><tbody>
          {o.events.map((e) => <tr><td>{e.type}<br /><Id v={e.id} label="event ID" /></td><td><Badge v={e.status} /></td><td class="nowrap">{fmt(e.received_at)}</td><td>{e.last_error ?? e.outcome ?? ''}</td></tr>)}
        </tbody></table></div>
      </>
    ),
  });
}));

// --------------------------------------------------------------------------------------------
// Customers
// --------------------------------------------------------------------------------------------

partnerAdmin(adminUi, { render, action, back, can });

adminUi.get('/customers', async (c) => {
  const rows = await customers.listCustomers(c.get('deps').sql, { search: c.req.query('q'), limit: 100 });
  return render(c, {
    title: 'Customers',
    body: (
      <>
        <h1>Customers</h1>
        <form method="get" action="/admin/customers" class="filters"><div class="wide"><label for="q">Name, organisation, email or ID</label><input id="q" name="q" type="search" value={c.req.query('q') ?? ''} /></div><button type="submit">Search</button></form>
        <div class="table-wrap"><table><thead><tr><th>Customer</th><th>Kind</th><th>Billing email</th><th>Status</th><th>Licences</th><th>Created</th></tr></thead><tbody>
          {rows.map((r) => <tr><td><a href={`/admin/customers/${r.id}`}>{r.organisation_name ?? r.display_name}</a></td><td>{words(r.kind)}</td><td>{r.billing_email}</td><td><Badge v={r.status} /></td><td>{r.entitlements}</td><td class="nowrap">{fmt(r.created_at)}</td></tr>)}
        </tbody></table></div>
        {can(c, 'customers:write') ? (
          <details class="card"><summary>New customer</summary><form method="post" action="/admin/customers"><Csrf token={c.get('csrf')} />
            <div class="row"><div><label for="kind">Kind</label><select id="kind" name="kind"><option>organisation</option><option>individual</option></select></div>
              <div><label for="dn">Display name</label><input id="dn" name="displayName" required /></div><div><label for="on">Organisation name</label><input id="on" name="organisationName" /></div>
              <div><label for="be">Billing email</label><input id="be" name="billingEmail" type="email" required /></div></div>
            <button type="submit">Create</button></form></details>
        ) : null}
      </>
    ),
  });
});

adminUi.post('/customers', action(async (c, f) => {
  const r = await customers.createCustomer(c.get('deps').sql, c.get('actor'), { kind: f.kind, displayName: f.displayName, organisationName: strOrNull(f.organisationName), billingEmail: f.billingEmail });
  return back(c, `/admin/customers/${r.id}`, 'Customer created');
}));

adminUi.get('/customers/:id', async (c) => {
  const sql = c.get('deps').sql;
  const cu = await customers.getCustomer(sql, c.req.param('id'));
  const ents = await customers.listCustomerEntitlements(sql, cu.id);
  const offers = await sql<{ sku: string; name: string; status: string }[]>`SELECT sku, name, status FROM offers WHERE status <> 'archived' ORDER BY name`;
  const purchases = await sql<{ id: string; checkout_id: string | null; source: string; currency: string; amount_total: number; status: string; created_at: Date }[]>`SELECT id, checkout_id, source, currency, amount_total, status, created_at FROM purchases WHERE customer_id = ${cu.id} ORDER BY created_at DESC`;
  const invoices = await listInvoices(sql, cu.id);
  return render(c, {
    title: cu.display_name,
    body: (
      <>
        <h1>{cu.organisation_name ?? cu.display_name} <Badge v={cu.status} /></h1>
        <Facts><Fact label="Billing email"><Id v={cu.billing_email} label="billing email" /></Fact><Fact label="Kind">{words(cu.kind)}</Fact><Fact label="Customer ID"><Id v={cu.id} label="customer ID" /></Fact>
          <Fact label="Stripe customer">{cu.stripeCustomers.length ? cu.stripeCustomers.map((s) => <div><Id v={s.stripe_customer_id} label="Stripe customer ID" />{s.livemode ? null : ' (test)'}</div>) : 'None yet'}</Fact></Facts>
        <h2>Licences</h2>
        <div class="table-wrap"><table><thead><tr><th>Licence</th><th>Limit</th><th>Valid</th><th>Status</th></tr></thead><tbody>
          {ents.map((e) => <tr><td><a href={`/admin/licenses/${e.license_id}`}>{e.product_name} {e.major_version} {editionLabel(e.edition_name)}</a><br /><Id v={e.license_id} label="licence ID" /></td>
            <td>{limitLabel(e)}{e.activation_model === 'device_seats' ? `, ${e.active_activations} in use` : ''}</td><td>{e.expires_at ? `${termLabel(e.term_type)}, until ${longDate(e.expires_at)}` : 'Perpetual'}</td><td><Badge v={e.status} />{e.review_required ? <Badge v="review" /> : null}</td></tr>)}
        </tbody></table></div>
        {can(c, 'entitlements:issue') ? (
          <details class="card"><summary>Give this customer a licence without payment</summary><form method="post" action={`/admin/customers/${cu.id}/grant`}><Csrf token={c.get('csrf')} />
            <div class="row"><div><label for="sku">Offer</label><select id="sku" name="offerSku">{offers.map((o) => <option value={o.sku}>{o.name} ({o.sku}, {o.status})</option>)}</select></div>
              <div><label for="qty">Quantity</label><input id="qty" name="quantity" type="number" min="1" value="1" /></div>
              <div><label for="exp">Expires (subscription/fixed terms)</label><input id="exp" name="expiresAt" type="datetime-local" /></div></div>
            <label for="reason">Reason (audited)</label><input id="reason" name="reason" required minlength={3} />
            <button type="submit">Grant</button></form></details>
        ) : null}
        <h2>People with access</h2>
        <div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>Verified</th><th></th></tr></thead><tbody>
          {cu.members.map((m) => <tr><td>{m.email}</td><td>{words(m.role)}</td><td>{fmt(m.email_verified_at)}</td><td>{can(c, 'customers:write') ? <form class="inline" method="post" action={`/admin/customers/${cu.id}/members/${m.portal_user_id}/remove`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Remove</button></form> : null}{can(c, 'customers:write') && m.mfa ? <form class="inline" method="post" action={`/admin/customers/${cu.id}/members/${m.portal_user_id}/reset-mfa`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Reset lost authenticator</button></form> : null}</td></tr>)}
        </tbody></table></div>
        {can(c, 'customers:write') ? <form method="post" action={`/admin/customers/${cu.id}/members`} class="card"><Csrf token={c.get('csrf')} /><div class="row"><div><label for="me">Add member email</label><input id="me" name="email" type="email" required /></div><div><label for="mr">Role</label><select id="mr" name="role"><option>member</option><option>admin</option><option>billing</option></select></div></div><button type="submit">Add member</button></form> : null}
        <h2>Purchases</h2>
        <div class="table-wrap"><table><thead><tr><th>Purchase</th><th>Source</th><th>Total</th><th>Status</th><th>When</th></tr></thead><tbody>
          {purchases.map((p) => <tr><td>{p.checkout_id && can(c, 'checkouts:read') ? <a href={`/admin/orders/${p.checkout_id}`}><code>{p.checkout_id}</code></a> : <code>{p.id}</code>}</td><td>{words(p.source)}</td><td>{p.source === 'admin_grant' ? '—' : money(p.amount_total, p.currency)}</td><td><Badge v={p.status} /></td><td>{fmt(p.created_at)}</td></tr>)}
        </tbody></table></div>
        <h2>Invoices and refunds</h2>
        {invoices.length === 0 ? <p class="muted">No invoices yet.</p> : (
          <div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Kind</th><th>Total</th><th>Issued</th><th></th></tr></thead><tbody>
            {invoices.map((i) => <tr><td>{invoiceNumber(c.get('deps').config, i.number, i.livemode)}</td><td>{i.kind}</td><td>{money(i.total, i.currency)}</td><td>{fmt(i.issued_at)}</td><td><a href={`/admin/invoices/${i.id}.pdf`}>PDF</a></td></tr>)}
          </tbody></table></div>
        )}
      </>
    ),
  });
});

adminUi.get('/invoices/:file', async (c) => {
  if (!can(c, 'customers:read')) throw new AppError('forbidden', 'Missing permission customers:read');
  const id = c.req.param('file').replace(/\.pdf$/, '');
  const { sql, config } = c.get('deps');
  const inv = await getInvoice(sql, id);
  return pdfResponse(renderInvoicePdf(config, inv), `${invoiceNumber(config, inv.number, inv.livemode)}.pdf`);
});

adminUi.post('/customers/:id/grant', action(async (c, f) => {
  const { sql, config } = c.get('deps');
  const r = await grantEntitlements(sql, config, c.get('actor'), { customerId: c.req.param('id'), offerSku: f.offerSku, quantity: Number(f.quantity || 1), expiresAt: strOrNull(f.expiresAt) ? new Date(f.expiresAt + 'Z') : null, reason: f.reason });
  return render(c, {
    title: 'Entitlements granted',
    body: (
      <div class="card"><h1>Entitlements granted</h1><p>Activation keys are shown <b>once</b>. Deliver them through a secure channel; they can be rotated later but not recovered.</p>
        <table><thead><tr><th>Licence</th><th>Activation key</th></tr></thead><tbody>{r.entitlements.map((e) => <tr><td><a href={`/admin/licenses/${e.licenseId}`}><code>{e.licenseId}</code></a></td><td>{e.activationKey === null ? 'Not needed (offline licence file)' : <code class="secret">{e.activationKey}</code>}</td></tr>)}</tbody></table>
        <p><a href={`/admin/customers/${c.req.param('id')}`}>Back to customer</a></p></div>
    ),
  });
}));
adminUi.post('/customers/:id/members', action(async (c, f) => {
  await customers.addMember(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.email ?? '', f.role as 'member', c.get('deps').config);
  return back(c, `/admin/customers/${c.req.param('id')}`, 'Member added');
}));
adminUi.post('/customers/:id/members/:userId/reset-mfa', action(async (c) => {
  await resetPortalTotp(c.get('deps').sql, c.get('actor'), c.req.param('userId')!);
  return back(c, `/admin/customers/${c.req.param('id')}`, 'Authenticator reset. They are signed out everywhere and can set up a new one.');
}));
adminUi.post('/customers/:id/members/:userId/remove', action(async (c) => {
  await customers.removeMember(c.get('deps').sql, c.get('actor'), c.req.param('id')!, c.req.param('userId')!);
  return back(c, `/admin/customers/${c.req.param('id')}`, 'Member removed');
}));

// --------------------------------------------------------------------------------------------
// Licences
// --------------------------------------------------------------------------------------------

adminUi.get('/licenses', async (c) => {
  const { sql } = c.get('deps');
  const rows = await searchLicenses(sql, { q: c.req.query('q'), status: c.req.query('status') || undefined, productSlug: c.req.query('product') || undefined, limit: 100 });
  const products = await sql<{ slug: string; name: string }[]>`SELECT slug, name FROM products WHERE status <> 'draft' ORDER BY name`;
  return render(c, {
    title: 'Licences',
    body: (
      <>
        <h1>Licences</h1>
        <form method="get" action="/admin/licenses" class="filters"><div class="wide"><label for="q">Licence ID, order reference, customer name or email</label><input id="q" name="q" type="search" value={c.req.query('q') ?? ''} /></div>
          <div><label for="pr">Product</label><select id="pr" name="product"><option value="">Any</option>{products.map((p) => <option value={p.slug} selected={p.slug === c.req.query('product')}>{p.name}</option>)}</select></div>
          <div><label for="st">Status</label><select id="st" name="status"><option value="">Any</option>{[['active', 'Active'], ['review', 'Needs review'], ['revoked', 'Revoked']].map(([v, t]) => <option value={v} selected={v === c.req.query('status')}>{t}</option>)}</select></div><button type="submit">Search</button></form>
        <div class="table-wrap"><table><thead><tr><th>Licence</th><th>Customer</th><th>Limit</th><th>Valid</th><th>Status</th></tr></thead><tbody>
          {rows.map((r) => <tr><td><a href={`/admin/licenses/${r.license_id}`}>{r.product_name} {r.major_version} {editionLabel(r.edition_name)}</a><br /><Id v={r.license_id} label="licence ID" /></td><td><a href={`/admin/customers/${r.customer_id}`}>{r.customer_name}</a></td><td class="nowrap">{limitLabel(r)}</td><td>{r.expires_at ? `${termLabel(r.term_type)}, until ${longDate(r.expires_at)}` : 'Perpetual'}</td><td><Badge v={r.status} />{r.review_required ? <Badge v="review" /> : null}</td></tr>)}
        </tbody></table></div>
        {rows.length === 100 ? <p class="muted">Showing the newest 100. Search to narrow them down.</p> : null}
      </>
    ),
  });
});

interface LicenceView {
  license_id: string; status: string; review_required: boolean; review_reason: string | null; customer_id: string; customer_display_name: string;
  product_name: string; major_version: number; edition_name: string; term_type: string; expires_at: Date | null; seats: number | null;
  current_issued_at: Date | null; current_key_ids: string[]; activationKeyHint: string | null; revoked_reason: string | null; revoked_at: Date | null;
  activation_model: string; organisation_name: string | null; snapshot: unknown; concurrent_users: number | 'unlimited' | null;
  replaces_license_id: string | null; replaced_by_license_id: string | null; product_slug: string;
  activations: Array<{ id: string; device_suffix: string; status: string; activated_at: Date; last_validated_at: Date | null; deactivated_at: Date | null; deactivated_by: string | null; counted_as_transfer: boolean }>;
  issuances: Array<{ issued_at: Date; artifact: string; activation_id: string | null; key_ids: string[]; reason: string; actor: string }>;
}

adminUi.get('/licenses/:id', async (c) => {
  const sql = c.get('deps').sql;
  const l = (await getLicenseDetail(sql, c.req.param('id'))) as unknown as LicenceView;
  const t = l.activation_model === 'device_seats' ? await licensing.transferStatus(sql, l.license_id) : null;
  const id = l.license_id;
  const offline = l.activation_model === 'concurrent_users';
  const replacements = offline ? await sql<{ sku: string; name: string }[]>`
    SELECT o.sku, o.name FROM offers o WHERE o.status <> 'archived' AND o.kind = 'single' AND EXISTS (SELECT 1 FROM offer_entitlement_components x JOIN product_edition_policies ep ON ep.id = x.edition_policy_id
      JOIN product_majors m ON m.id = ep.product_major_id JOIN products p ON p.id = m.product_id WHERE x.offer_id = o.id AND p.slug = ${l.product_slug}) ORDER BY o.name` : [];
  const F = ({ path, title, open, children }: { path: string; title: string; open?: boolean; children?: Child }) => <details class="card" open={open}><summary>{title}</summary><form method="post" action={`/admin/licenses/${id}/${path}`}><Csrf token={c.get('csrf')} />{children}</form></details>;
  return render(c, {
    title: `${l.product_name} ${l.major_version} ${editionLabel(l.edition_name)}`,
    body: (
      <>
        <div class="page-head"><div><h1>{l.product_name} {l.major_version} {editionLabel(l.edition_name)} <Badge v={l.status} />{l.review_required ? <> <Badge v="review" /></> : null}</h1>
          <p>Belongs to <a href={`/admin/customers/${l.customer_id}`}>{l.customer_display_name}</a></p></div>
          <div class="actions"><a class="button" href={`/admin/licenses/${id}/file`}>Download licence file</a></div></div>
        {l.review_required ? <div class="flash err" role="status">Needs review: {l.review_reason}</div> : null}
        <div class="card"><Facts>
          <Fact label="Licence ID"><Id v={id} label="licence ID" /></Fact>
          <Fact label="Limit">{limitLabel(l)}</Fact>
          <Fact label="Valid">{l.expires_at ? `${termLabel(l.term_type)}, until ${longDate(l.expires_at)}` : 'Perpetual'}</Fact>
          {offline ? <Fact label="Licensed to">{l.organisation_name}</Fact> : <Fact label="Activation key">Ends …{l.activationKeyHint ?? '—'}</Fact>}
          <Fact label="Last signed">{fmt(l.current_issued_at)}<br /><span class="muted">with {l.current_key_ids.join(', ')}</span></Fact>
        </Facts>{l.revoked_reason ? <p>Revoked: {l.revoked_reason} ({fmt(l.revoked_at)})</p> : null}
          {l.replaces_license_id ? <p>Replaces <a href={`/admin/licenses/${l.replaces_license_id}`}><code>{l.replaces_license_id}</code></a></p> : null}
          {l.replaced_by_license_id ? <p>Replaced by <a href={`/admin/licenses/${l.replaced_by_license_id}`}><code>{l.replaced_by_license_id}</code></a></p> : null}
          <p class="muted">{offline ? 'This licence works offline. Revoking it, refunding it or lowering its limit stops new downloads but cannot change a file that is already installed; a fixed-term file stops at its end date.'
            : 'Revocation affects future server interactions (activate/renew); installations that stay offline keep working until they next contact the server.'}</p></div>
        {l.activation_model === 'device_seats' ? (
          <>
            <h2>Devices</h2>
            <p>Transfers in the last 365 days: {t!.used} used, {t!.granted} granted, {t!.remaining} of {t!.allowance} remaining.</p>
            <div class="table-wrap"><table><thead><tr><th>Activation</th><th>Device</th><th>Status</th><th>Activated</th><th>Last validated</th><th>Released</th><th></th></tr></thead><tbody>
              {l.activations.map((a) => <tr><td><code>{a.id}</code>{a.counted_as_transfer ? <span class="muted"> (transfer)</span> : null}</td><td>…{a.device_suffix}</td><td><Badge v={a.status} /></td><td>{fmt(a.activated_at)}</td><td>{fmt(a.last_validated_at)}</td><td>{a.deactivated_at ? `${fmt(a.deactivated_at)} by ${a.deactivated_by}` : ''}</td>
                <td>{a.status === 'active' && can(c, 'activations:release') ? <form class="inline" method="post" action={`/admin/activations/${a.id}/release`}><Csrf token={c.get('csrf')} /><input type="hidden" name="licenseId" value={id} /><button class="secondary" type="submit">Release</button></form> : null}</td></tr>)}
            </tbody></table></div>
            {can(c, 'transfers:write') ? <>
              <F path="transfers/grant" title="Allow extra device transfers"><label for="amt">How many</label><input id="amt" name="amount" type="number" min="1" max="100" value="1" /><label for="gr">Reason</label><input id="gr" name="reason" required /><button type="submit">Grant</button></F>
              <F path="transfers/reset" title="Start the 12-month transfer count again"><label for="rr">Reason</label><input id="rr" name="reason" required /><button type="submit">Reset</button></F>
            </> : null}
            {can(c, 'entitlements:issue') ? <F path="amend" title="Change the number of devices"><label for="seats">Devices</label><input id="seats" name="seats" type="number" min="1" value={String(l.seats ?? 1)} /><label for="ar">Reason</label><input id="ar" name="reason" required /><button type="submit">Amend</button></F> : null}
          </>
        ) : offline ? (l.status === 'active' ? <>
          <h2>Change this licence</h2>
            {can(c, 'entitlements:issue') && (l.concurrent_users !== 'unlimited' || l.expires_at) ? <F path="amend" title="Change the limit or end date">
              {l.concurrent_users !== 'unlimited' ? <><label for="cu">Users at once</label><input id="cu" name="concurrentUsers" type="number" min="1" placeholder={String(l.concurrent_users)} /></> : null}
              {l.expires_at ? <><label for="ex">Valid until (end of day, UTC)</label><input id="ex" name="expiresAt" type="date" /></> : null}
              <label for="ar">Reason</label><input id="ar" name="reason" required /><p class="muted">Leave a field blank to keep it. The customer is emailed to install the new file.</p><button type="submit">Update licence</button></F> : null}
            {can(c, 'entitlements:issue') && can(c, 'entitlements:revoke') ? <F path="replace" title="Replace with another edition"><label for="ro">New edition</label>
              <select id="ro" name="offerSku" required><option value="">Choose an offer</option>{replacements.map((o) => <option value={o.sku}>{o.name}</option>)}</select>
              <label for="rq">Quantity</label><input id="rq" name="quantity" type="number" min="1" value="1" /><label for="rr2">Reason</label><input id="rr2" name="reason" required />
              <label for="rcf">Type the licence id to confirm</label><input id="rcf" name="confirm" required /><p class="muted">Issues a new licence and revokes this one. No payment is taken.</p><button type="submit">Issue replacement</button></F> : null}
          </> : null) : <p class="muted">This edition does not track devices.</p>}
        <h2>Other actions</h2>
        {l.review_required && can(c, 'entitlements:issue') ? <F path="clear-review" title="Finish the review and keep the licence" open><p>Flagged for review: {l.review_reason}</p><label for="crr">Decision / reason</label><input id="crr" name="reason" required /><button type="submit">Mark reviewed (keep active)</button></F> : null}
          {can(c, 'licenses:issue') ? <F path="reissue" title="Sign again, or correct the organisation name"><label for="org">Organisation name (blank keeps)</label><input id="org" name="organisationName" value={l.organisation_name ?? ''} /><label for="rir">Reason</label><input id="rir" name="reason" required /><button type="submit">Re-issue (same licence id)</button></F> : null}
          {can(c, 'licenses:issue') && !offline ? <F path="rotate-key" title="Replace the activation key"><p>Rotate the activation key. The old key stops working; activations are unaffected. The new key is shown once.</p><button type="submit">Rotate activation key</button></F> : null}
          {can(c, 'entitlements:revoke') ? (l.status === 'revoked'
            ? <F path="unrevoke" title="Undo the revocation"><label for="ur">Reason</label><input id="ur" name="reason" required /><label for="uc">Type the licence id to confirm</label><input id="uc" name="confirm" required /><button type="submit">Un-revoke</button></F>
            : <F path="revoke" title="Revoke this licence"><label for="rv">Reason</label><input id="rv" name="reason" required /><label for="rc">Type the licence id to confirm</label><input id="rc" name="confirm" required /><button class="danger" type="submit">Revoke</button></F>) : null}
        <h2>Issuance history</h2>
        <div class="table-wrap"><table><thead><tr><th>When</th><th>Signed</th><th>Keys</th><th>Reason</th><th>Actor</th></tr></thead><tbody>
          {l.issuances.map((i) => <tr><td>{fmt(i.issued_at)}</td><td>{words(i.artifact)}{i.activation_id ? ` ${i.activation_id}` : ''}</td><td>{i.key_ids.join(', ')}</td><td>{i.reason}</td><td>{i.actor}</td></tr>)}
        </tbody></table></div>
        <details class="card"><summary>Terms frozen when this was bought</summary><pre class="detail-json">{JSON.stringify(l.snapshot, null, 2)}</pre></details>
      </>
    ),
  });
});

adminUi.get('/licenses/:id/file', async (c) => {
  if (!can(c, 'licenses:read')) return c.text('Forbidden', 403);
  try {
    const f = await licensing.licenseFileForDownload(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id'));
    c.header('Content-Disposition', `attachment; filename="${f.fileName}"`);
    return c.json(f.envelope);
  } catch (e) {
    return back(c, `/admin/licenses/${c.req.param('id')}`, toAppError(e).message, 'err');
  }
});

const confirmed = (f: Record<string, string>, id: string) => {
  if (f.confirm?.trim() !== id) throw new AppError('precondition_failed', 'Confirmation text did not match the licence id');
};
adminUi.post('/licenses/:id/revoke', action(async (c, f) => {
  confirmed(f, c.req.param('id')!);
  await licensing.revokeEntitlement(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { reason: f.reason ?? '' });
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Revoked');
}));
adminUi.post('/licenses/:id/unrevoke', action(async (c, f) => {
  confirmed(f, c.req.param('id')!);
  await licensing.unrevokeEntitlement(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.reason ?? '');
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Revocation reversed');
}));
adminUi.post('/licenses/:id/reissue', action(async (c, f) => {
  await licensing.reissueLicense(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!, { reason: f.reason ?? '', organisationName: strOrNull(f.organisationName) ?? undefined });
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Re-issued with the same licence id');
}));
/** A date from a form: the licence stays valid until the end of that day (UTC). */
const endOfDay = (s: string) => {
  const d = new Date(`${s}T23:59:59Z`);
  if (Number.isNaN(d.getTime())) throw new AppError('validation_failed', 'Enter a valid date');
  return d;
};
adminUi.post('/licenses/:id/replace', action(async (c, f) => {
  confirmed(f, c.req.param('id')!);
  const r = await replaceLicense(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!, { offerSku: f.offerSku, quantity: Number(f.quantity || 1), reason: f.reason ?? '' });
  return back(c, `/admin/licenses/${r.licenseId}`, 'Replacement licence issued. The customer has been emailed to install it.');
}));
adminUi.post('/licenses/:id/amend', action(async (c, f) => {
  await licensing.amendEntitlement(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!, {
    ...(f.seats ? { seats: Number(f.seats) } : {}), ...(f.concurrentUsers ? { concurrentUsers: Number(f.concurrentUsers) } : {}),
    ...(f.expiresAt ? { expiresAt: endOfDay(f.expiresAt) } : {}), reason: f.reason ?? '',
  });
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Entitlement amended');
}));
adminUi.post('/licenses/:id/clear-review', action(async (c, f) => {
  await licensing.amendEntitlement(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!, { clearReview: true, reason: f.reason ?? '' });
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Review cleared');
}));
adminUi.post('/licenses/:id/transfers/grant', action(async (c, f) => {
  await licensing.grantTransfers(c.get('deps').sql, c.get('actor'), c.req.param('id')!, Number(f.amount), f.reason ?? '');
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Transfers granted');
}));
adminUi.post('/licenses/:id/transfers/reset', action(async (c, f) => {
  await licensing.resetTransfers(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.reason ?? '');
  return back(c, `/admin/licenses/${c.req.param('id')}`, 'Transfer window reset');
}));
adminUi.post('/licenses/:id/rotate-key', action(async (c) => {
  const r = await licensing.rotateActivationKey(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!);
  return render(c, { title: 'New activation key', body: <div class="card"><h1>New activation key</h1><p>Shown once. The previous key no longer works.</p><code class="secret">{r.activationKey}</code><p><a href={`/admin/licenses/${r.licenseId}`}>Back to licence</a></p></div> });
}));
adminUi.post('/activations/:id/release', action(async (c, f) => {
  await licensing.releaseActivation(c.get('deps').sql, c.get('actor'), c.req.param('id')!, 'support', c.get('deps').config);
  return back(c, `/admin/licenses/${f.licenseId}`, 'Device released (an offline device learns this on its next renew)');
}));

// --------------------------------------------------------------------------------------------
// Signing keys
// --------------------------------------------------------------------------------------------

adminUi.get('/keys', async (c) => {
  const sql = c.get('deps').sql;
  const list = await keys.listSigningKeys(sql);
  const compat = await keys.listCompatibilities(sql);
  const majors = await sql<{ id: string; label: string }[]>`SELECT m.id, p.slug || ' v' || m.major_version AS label FROM product_majors m JOIN products p ON p.id = m.product_id ORDER BY 2`;
  const m = can(c, 'signing_keys:manage');
  return render(c, {
    title: 'Signing keys',
    body: (
      <>
        <h1>Signing keys</h1>
        <p class="muted">Private keys are AES-256-GCM encrypted in PostgreSQL under SIGNING_KEK_V{c.get('deps').config.signingKeks.activeVersion} (Workers Secret) and are never displayed or exported here. They are decrypted only inside the Worker to sign — this is application-level encryption, not an HSM.</p>
        <div class="table-wrap"><table class="key-table"><thead><tr><th>Key id</th><th>Algorithm</th><th>Status</th><th>Origin</th><th>KEK</th><th>Public key (base64url)</th><th>Created</th><th></th></tr></thead><tbody>
          {list.map((k) => <><tr><td><code>{k.keyId}</code></td><td>{k.algorithm}</td><td><Badge v={k.status} /></td><td>{k.origin}</td><td>v{k.kekVersion}</td><td><a class="table-action" data-dialog-open={`public-key-${k.keyId}`} href={`/admin/keys/${k.keyId}/public`}>Show public key</a></td><td class="nowrap">{fmt(k.createdAt)}</td>
            <td>{m && k.status === 'generated' ? <form class="inline" method="post" action={`/admin/keys/${k.keyId}/publish`}><Csrf token={c.get('csrf')} /><button type="submit">Publish</button></form> : null}</td></tr>
            {m && (k.status === 'published' || k.status === 'generated') ? <tr class="key-action-row"><td colspan={8}><details class="key-action"><summary>Retire / compromise {k.keyId}</summary>
              <form method="post" action={`/admin/keys/${k.keyId}/retire`}><Csrf token={c.get('csrf')} />
                <div class="row"><div><label for={`reason-${k.keyId}`}>Reason</label><input id={`reason-${k.keyId}`} name="reason" required /></div><div><label for={`confirm-${k.keyId}`}>Type key id to confirm</label><input id={`confirm-${k.keyId}`} name="confirm" required /></div></div>
                <label><input type="checkbox" name="force" /> Force even if a product is left without eligible keys</label><label><input type="checkbox" name="compromised" /> Mark compromised</label><button class="danger" type="submit">Apply</button>
              </form></details></td></tr> : null}</>)}
        </tbody></table></div>
        {list.map(k => <DetailDialog id={`public-key-${k.keyId}`} title={`Public key: ${k.keyId}`} copyId={`public-key-data-${k.keyId}`}><p class="muted">{k.algorithm} · base64url</p><pre class="public-key-value" id={`public-key-data-${k.keyId}`}>{k.publicKey}</pre></DetailDialog>)}
        <h2>Trust and eligibility per product major</h2>
        <KeyCompatTable rows={compat} />
        {m ? (
          <div class="key-forms">
            <form method="post" action="/admin/keys" class="card"><Csrf token={c.get('csrf')} /><h2>Generate keypair</h2>
              <label for="alg">Algorithm</label><select id="alg" name="algorithm">{ALGORITHMS.map((a) => <option>{a}</option>)}</select>
              <label for="kid">Key id (blank = repass-&lt;alg&gt;-&lt;year&gt;)</label><input id="kid" name="keyId" pattern="[A-Za-z0-9_.-]{1,128}" />
              <p class="muted">Generating changes nothing until the key is published, trusted by a shipped minimum release, and marked eligible.</p><div class="form-actions"><button type="submit">Generate</button></div></form>
            <form method="post" action="/admin/keys/trust" class="card"><Csrf token={c.get('csrf')} /><h2>Record trust</h2>
              <label>Key</label><select name="keyId">{list.map((k) => <option>{k.keyId}</option>)}</select>
              <label>Product major</label><select name="productMajorId">{majors.map((x) => <option value={x.id}>{x.label}</option>)}</select>
              <label>First release embedding the key</label><input name="trustedSinceVersion" required placeholder="2.1.0" /><label>Last release embedding it (optional)</label><input name="trustedUntilVersion" />
              <div class="form-actions"><button type="submit">Save trust</button></div></form>
            <form method="post" action="/admin/keys/eligibility" class="card"><Csrf token={c.get('csrf')} /><h2>Eligibility</h2>
              <label>Key</label><select name="keyId">{list.map((k) => <option>{k.keyId}</option>)}</select>
              <label>Product major</label><select name="productMajorId">{majors.map((x) => <option value={x.id}>{x.label}</option>)}</select>
              <label><input type="checkbox" name="eligible" checked /> Eligible for issuance</label><div class="form-actions"><button type="submit">Apply</button></div></form>
          </div>
        ) : null}
        <p><a href="/admin/keys/export">Download trusted public keys (JSON)</a></p>
      </>
    ),
  });
});

adminUi.get('/keys/:id/public', async c => {
  if (!can(c, 'signing_keys:read_public')) return render(c, { title: 'Public key', body: <p>Missing permission signing_keys:read_public.</p> }, 403);
  const key = (await keys.listSigningKeys(c.get('deps').sql)).find(k => k.keyId === c.req.param('id'));
  if (!key) return render(c, { title: 'Public key unavailable', body: <p>Key not found.</p> }, 404);
  return render(c, { title: 'Public key', body: <section class="card"><h1>Public key</h1><p>{key.keyId} · {key.algorithm}</p><pre id="public-key-data" class="public-key-value">{key.publicKey}</pre><div class="dialog-actions"><button type="button" data-copy-target="public-key-data">Copy public key</button><span data-copy-status role="status"></span></div><p><a href="/admin/keys">Back to signing keys</a></p></section> });
});

adminUi.post('/keys', action(async (c, f) => {
  if (!isSignatureAlgorithm(f.algorithm)) throw new AppError('validation_failed', 'Unknown algorithm');
  const k = await keys.generateSigningKey(c.get('deps').sql, c.get('deps').config.signingKeks, (requireManage(c), c.get('actor')), { algorithm: f.algorithm, keyId: strOrNull(f.keyId) ?? undefined });
  return back(c, '/admin/keys', `Generated ${k.keyId}`);
}));
function requireManage(c: Ctx) {
  const a = c.get('actor') as Actor;
  if (!a.permissions?.has('signing_keys:manage')) throw new AppError('forbidden', 'Missing permission signing_keys:manage');
  if (!a.mfaAt || Date.now() - a.mfaAt.getTime() > 15 * 60_000) throw new AppError('forbidden', 'This action requires re-authentication with your authenticator code (step-up)');
}
adminUi.post('/keys/:id/publish', action(async (c) => (requireManage(c), await keys.publishSigningKey(c.get('deps').sql, c.get('actor'), c.req.param('id')!), back(c, '/admin/keys', 'Published'))));
adminUi.post('/keys/trust', action(async (c, f) => {
  requireManage(c);
  await keys.setKeyTrust(c.get('deps').sql, c.get('actor'), { keyId: f.keyId!, productMajorId: f.productMajorId!, trustedSinceVersion: f.trustedSinceVersion!, trustedUntilVersion: strOrNull(f.trustedUntilVersion) });
  return back(c, '/admin/keys', 'Trust recorded');
}));
adminUi.post('/keys/eligibility', action(async (c, f) => {
  requireManage(c);
  await keys.setKeyEligibility(c.get('deps').sql, c.get('actor'), { keyId: f.keyId!, productMajorId: f.productMajorId!, eligible: bool(f.eligible) });
  return back(c, '/admin/keys', 'Eligibility updated');
}));
adminUi.post('/keys/:id/retire', action(async (c, f) => {
  requireManage(c);
  if (f.confirm?.trim() !== c.req.param('id')) throw new AppError('precondition_failed', 'Confirmation text did not match the key id');
  await keys.retireSigningKey(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { reason: f.reason ?? '', force: bool(f.force), compromised: bool(f.compromised) });
  return back(c, '/admin/keys', bool(f.compromised) ? 'Marked compromised' : 'Retired');
}));
adminUi.get('/keys/export', async (c) => {
  if (!can(c, 'signing_keys:read_public')) return c.text('Forbidden', 403);
  c.header('Content-Disposition', 'attachment; filename="repass-trusted-public-keys.json"');
  return c.json({ generatedAt: new Date().toISOString(), keys: await keys.exportTrustedKeys(c.get('deps').sql) });
});

// --------------------------------------------------------------------------------------------
// Billing: checkouts, Stripe events, mappings, jobs
// --------------------------------------------------------------------------------------------

adminUi.get('/billing', async (c) => {
  const sql = c.get('deps').sql;
  const [events, jobs, mappings] = await Promise.all([
    billing.listStripeEvents(sql, { limit: 30, status: c.req.query('events') || undefined }),
    listJobs(sql, { limit: 30, status: c.req.query('jobs') || undefined }), stripeSync.listMappings(sql, c.get('deps').stripe.livemode),
  ]);
  const rec = can(c, 'webhooks:reconcile');
  return render(c, {
    title: 'Payments',
    body: (
      <>
        <h1>Payments</h1>
        <p>To look up one purchase, use <a href="/admin/orders">Orders</a>.</p>
        {rec ? <div class="card"><form class="inline" method="post" action="/admin/billing/reconcile"><Csrf token={c.get('csrf')} /><input type="hidden" name="kind" value="checkouts" /><button type="submit">Reconcile open checkouts</button></form>
          <form class="inline" method="post" action="/admin/billing/reconcile"><Csrf token={c.get('csrf')} /><input type="hidden" name="kind" value="subscriptions" /><button type="submit">Reconcile subscriptions</button></form>
          <form class="inline" method="post" action="/admin/billing/reconcile"><Csrf token={c.get('csrf')} /><input type="hidden" name="kind" value="backfill" /><input type="hidden" name="after" value={c.req.query('after') ?? ''} /><button class="secondary" type="submit">{c.req.query('after') ? 'Continue Stripe backfill' : 'Backfill Stripe events (3 days)'}</button></form></div> : null}
        <h2>Stripe products</h2>
        <div class="table-wrap"><table><thead><tr><th>SKU</th><th>Offer</th><th>Stripe product</th><th>Sync</th><th>Error</th></tr></thead><tbody>
          {mappings.map((m) => <tr><td>{m.sku}</td><td>{m.offer_name} <Badge v={m.offer_status} /></td><td><code>{m.stripe_product_id ?? '—'}</code></td><td><Badge v={m.sync_state} /></td><td class="muted">{m.last_error ?? ''}</td></tr>)}
        </tbody></table></div>
        <h2>Stripe events <a href="/admin/billing?events=failed">failed</a> · <a href="/admin/billing?events=dead">dead</a> · <a href="/admin/billing">all</a></h2>
        <div class="table-wrap"><table><thead><tr><th>Event</th><th>Type</th><th>Status</th><th>Attempts</th><th>Outcome / error</th><th>Received</th><th></th></tr></thead><tbody>
          {events.map((e) => <tr><td><code>{e.id}</code></td><td>{e.type}</td><td><Badge v={e.status} /></td><td>{e.attempts}</td><td class="muted">{e.outcome ?? e.last_error ?? ''}</td><td>{fmt(e.received_at)}</td>
            <td>{rec && e.status !== 'ignored' ? <form class="inline" method="post" action={`/admin/billing/events/${e.id}/replay`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Replay</button></form> : null}</td></tr>)}
        </tbody></table></div>
        <h2>Jobs <a href="/admin/billing?jobs=dead">dead</a> · <a href="/admin/billing?jobs=pending">pending</a></h2>
        <div class="table-wrap"><table><thead><tr><th>Id</th><th>Kind</th><th>Status</th><th>Attempts</th><th>Next run</th><th>Error</th><th></th></tr></thead><tbody>
          {jobs.map((j) => <tr><td>{j.id}</td><td>{j.kind}</td><td><Badge v={j.status} /></td><td>{j.attempts}/{j.max_attempts}</td><td>{fmt(j.run_after)}</td><td class="muted">{j.last_error ?? ''}</td>
            <td>{rec && j.status === 'dead' ? <form class="inline" method="post" action={`/admin/billing/jobs/${j.id}/retry`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Retry</button></form> : null}</td></tr>)}
        </tbody></table></div>
      </>
    ),
  });
});

adminUi.post('/billing/reconcile', action(async (c, f) => {
  const a = c.get('actor');
  if (!a.permissions?.has('webhooks:reconcile')) throw new AppError('forbidden', 'Missing permission webhooks:reconcile');
  const { sql, config, stripe } = c.get('deps');
  let msg: string;
  if (f.kind === 'checkouts') msg = (await billing.reconcileCheckouts(sql, config, stripe, 10)).join(' | ') || 'Nothing to reconcile';
  else if (f.kind === 'subscriptions') msg = (await billing.reconcileSubscriptions(sql, config, stripe, 10)).join(' | ') || 'No live subscriptions';
  else {
    const r = await billing.backfillEvents(sql, stripe, a, Math.floor(Date.now() / 1000) - 3 * 86400, f.after);
    msg = `Read ${r.fetched} Stripe events; ${r.stored} were new.${r.next ? ' There are more: press Continue Stripe backfill.' : ''}`;
    if (r.next) return back(c, `/admin/billing?after=${r.next}`, msg);
  }
  return back(c, '/admin/billing', msg.slice(0, 280));
}));
adminUi.post('/billing/events/:id/replay', action(async (c) => (await billing.replayStripeEvent(c.get('deps').sql, c.get('actor'), c.req.param('id')!), back(c, '/admin/billing', 'Event queued for replay'))));
adminUi.post('/billing/jobs/:id/retry', action(async (c) => {
  if (!can(c, 'webhooks:reconcile')) throw new AppError('forbidden', 'Missing permission webhooks:reconcile');
  await retryDeadJob(c.get('deps').sql, Number(c.req.param('id')));
  return back(c, '/admin/billing', 'Job re-queued');
}));

// --------------------------------------------------------------------------------------------
// Email
// --------------------------------------------------------------------------------------------

adminUi.get('/email', async (c) => {
  const sql = c.get('deps').sql;
  const [rows, templates] = await Promise.all([email.listEmails(sql, { status: c.req.query('status') || undefined, limit: 100 }), email.listTemplates(sql)]);
  return render(c, {
    title: 'Email',
    body: (
      <>
        <h1>Transactional email (MailerSend)</h1>
        <p class="muted">Transport: <b>{c.get('deps').config.mailTransport}</b>. {c.get('deps').config.has('MAILERSEND_WEBHOOK_SECRET') ? 'Delivery webhooks configured: delivered/bounced states are tracked.' : 'Delivery webhooks are NOT configured: "sent" means accepted by MailerSend, not delivered.'}</p>
        <p><a href="/admin/email?status=dead">dead</a> · <a href="/admin/email?status=uncertain">uncertain</a> · <a href="/admin/email?status=failed">failed</a> · <a href="/admin/email">all</a></p>
        <div class="table-wrap"><table><thead><tr><th>Email</th><th>Template</th><th>Status</th><th>Attempts</th><th>Provider id</th><th>Error</th><th>Created</th><th></th></tr></thead><tbody>
          {rows.map((r) => <tr><td><div class="cell-stack"><code>{r.id}</code><span class="metadata muted">{r.business_key}</span></div></td><td>{r.template_key}</td><td><Badge v={r.status} /></td><td>{r.attempts}</td><td><code>{r.provider_message_id ?? '—'}</code></td><td class="muted">{r.last_error ?? ''}</td><td class="nowrap">{fmt(r.created_at)}</td>
            <td>{can(c, 'email:retry') && ['dead', 'failed', 'uncertain'].includes(r.status) ? <form class="inline" method="post" action={`/admin/email/${r.id}/retry`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Retry</button></form> : null}
              {can(c, 'email:retry') && r.status === 'uncertain' ? <><form class="inline" method="post" action={`/admin/email/${r.id}/resolve`}><Csrf token={c.get('csrf')} /><input type="hidden" name="outcome" value="sent" /><button class="secondary" type="submit">Mark sent</button></form><form class="inline" method="post" action={`/admin/email/${r.id}/resolve`}><Csrf token={c.get('csrf')} /><input type="hidden" name="outcome" value="dead" /><button class="secondary" type="submit">Mark not sent</button></form></> : null}</td></tr>)}
        </tbody></table></div>
        <h2>Templates</h2>
        {templates.map((t) => (
          <details class="card"><summary>{t.template_key} ({t.locale}, {t.category}) <Badge v={t.status} /></summary>
            {can(c, 'email:templates') ? (
              <form method="post" action={`/admin/email/templates/${t.id}`}><Csrf token={c.get('csrf')} />
                <label>Subject</label><input name="subject" value={t.subject} /><label>HTML ({'{{var}}'} escaped, {'{{{var}}}'} server-built HTML)</label><textarea name="htmlBody">{t.html_body}</textarea>
                <label>Text</label><textarea name="textBody">{t.text_body}</textarea><label>MailerSend template id (optional; overrides the bodies above)</label><input name="mailersendTemplateId" value={t.mailersend_template_id ?? ''} />
                <label>Status</label><select name="status"><option selected={t.status === 'active'}>active</option><option selected={t.status === 'disabled'}>disabled</option></select><button type="submit">Save template</button></form>
            ) : <code>{t.subject}</code>}
          </details>
        ))}
      </>
    ),
  });
});
adminUi.post('/email/:id/retry', action(async (c) => (await email.retryEmail(c.get('deps').sql, c.get('actor'), c.req.param('id')!), back(c, '/admin/email', 'Queued for retry'))));
adminUi.post('/email/:id/resolve', action(async (c, f) => (await email.markEmailResolved(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.outcome as 'sent'), back(c, '/admin/email', 'Resolved'))));
adminUi.post('/email/templates/:id', action(async (c, f) => {
  await email.updateTemplate(c.get('deps').sql, c.get('actor'), c.req.param('id')!, { subject: f.subject, htmlBody: f.htmlBody, textBody: f.textBody, mailersendTemplateId: strOrNull(f.mailersendTemplateId), status: f.status as 'active' });
  return back(c, '/admin/email', 'Template saved');
}));

// --------------------------------------------------------------------------------------------
// Access: administrators, roles, service accounts, API tokens
// --------------------------------------------------------------------------------------------

adminUi.get('/access', async (c) => {
  const sql = c.get('deps').sql;
  const a = c.get('actor');
  const manage = can(c, 'admins:manage');
  const [adminRows, roles, svcs, tokens] = await Promise.all([manage ? admins.listAdmins(sql) : [], admins.listRoles(sql), manage ? admins.listServiceAccounts(sql) : [], admins.listApiTokens(sql, a)]);
  const myScopes = ALL_PERMISSIONS.filter((p) => a.permissions?.has(p));
  return render(c, {
    title: 'Access',
    body: (
      <>
        <h1>Access</h1>
        <h2>API tokens</h2>
        <p class="muted">Bearer tokens for the terminal/automation admin API. Secrets are shown once and stored only as HMAC digests. High-risk scopes are limited to 30 days. See docs/runbooks/terminal-admin-api.md for the macOS Keychain workflow.</p>
        <div class="table-wrap"><table><thead><tr><th>Name</th><th>Owner</th><th>Scopes</th><th>Expires</th><th>Last used</th><th>Status</th><th></th></tr></thead><tbody>
          {tokens.map((t) => <tr><td>{t.name}<br /><code class="muted">rpl_…_{t.lookup_id}</code></td><td><code>{t.admin_user_id ?? t.service_account_id}</code></td><td>{t.scopes.join(', ')}</td><td>{fmt(t.expires_at)}</td><td>{fmt(t.last_used_at)}</td><td>{t.revoked_at ? <Badge v="revoked" /> : new Date(t.expires_at) < new Date() ? <Badge v="expired" /> : <Badge v="active" />}</td>
            <td>{!t.revoked_at ? <form class="inline" method="post" action={`/admin/access/tokens/${t.id}/revoke`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Revoke</button></form> : null}
              {!t.revoked_at && (t.service_account_id ? can(c, 'tokens:manage') : true) ? <form class="inline" method="post" action={`/admin/access/tokens/${t.id}/rotate`}><Csrf token={c.get('csrf')} /><button class="secondary" type="submit">Rotate</button></form> : null}</td></tr>)}
        </tbody></table></div>
        <details class="card"><summary>Create an API token</summary><form method="post" action="/admin/access/tokens"><Csrf token={c.get('csrf')} />
          <div class="row"><div><label>Name</label><input name="name" required /></div><div><label>Owner</label><select name="serviceAccountId"><option value="">Me (personal access token)</option>{can(c, 'tokens:manage') ? svcs.map((s) => <option value={s.id}>service account {s.name}</option>) : null}</select></div>
            <div><label>Expires in days</label><input name="expiresInDays" type="number" min="1" max="365" value="30" /></div><div><label>Requests per minute</label><input name="rateLimitPerMinute" type="number" min="1" value="120" /></div></div>
          <label>Allowed source CIDRs (comma-separated, optional)</label><input name="allowedCidrs" placeholder="203.0.113.0/24, 2001:db8::/32" />
          <fieldset><legend>Scopes</legend>{myScopes.map((p) => <label><input type="checkbox" name="scopes" value={p} /> {p}{HIGH_RISK_SCOPES.has(p) ? ' (high risk)' : ''}</label>)}</fieldset>
          <button type="submit">Create token</button></form></details>
        {manage ? (
          <>
            <h2>Administrators</h2>
            <div class="table-wrap"><table><thead><tr><th>Email</th><th>Name</th><th>Roles</th><th>MFA</th><th>Status</th><th>Last login</th><th></th></tr></thead><tbody>
              {adminRows.map((u) => <tr><td>{u.email}</td><td>{u.display_name}</td><td>{u.roles}</td><td>{u.totp_enrolled ? 'enrolled' : 'pending'}</td><td><Badge v={u.status} /></td><td>{fmt(u.last_login_at)}</td>
                <td><details><summary>Manage</summary>
                  <form method="post" action={`/admin/access/admins/${u.id}/roles`}><Csrf token={c.get('csrf')} />{roles.map((r) => <label><input type="checkbox" name="roles" value={r.id} checked={u.roles.split(',').includes(r.id)} /> {r.name}</label>)}<button type="submit">Set roles</button></form>
                  <form method="post" action={`/admin/access/admins/${u.id}/status`}><Csrf token={c.get('csrf')} /><input type="hidden" name="status" value={u.status === 'active' ? 'disabled' : 'active'} /><label>Type admin id to confirm</label><input name="confirm" placeholder={u.id} required /><button class={u.status === 'active' ? 'danger' : ''} type="submit">{u.status === 'active' ? 'Disable' : 'Enable'}</button></form>
                  <form method="post" action={`/admin/access/admins/${u.id}/reset-mfa`}><Csrf token={c.get('csrf')} /><label>Type admin id to confirm</label><input name="confirm" placeholder={u.id} required /><button class="secondary" type="submit">Reset authenticator</button></form>
                </details></td></tr>)}
            </tbody></table></div>
            <details class="card"><summary>Invite administrator</summary><form method="post" action="/admin/access/admins"><Csrf token={c.get('csrf')} />
              <div class="row"><div><label>Email</label><input name="email" type="email" required /></div><div><label>Name</label><input name="displayName" required /></div></div>
              {roles.map((r) => <label><input type="checkbox" name="roles" value={r.id} /> {r.name} — <span class="muted">{r.description}</span></label>)}
              <p class="muted">The invitee signs in with an email link and must enrol an authenticator before gaining access.</p><button type="submit">Invite</button></form></details>
            <h2>Service accounts</h2>
            <div class="table-wrap"><table><thead><tr><th>Name</th><th>Scope ceiling</th><th>Status</th><th></th></tr></thead><tbody>
              {svcs.map((s) => <tr><td>{s.name}<br /><code class="muted">{s.id}</code></td><td>{s.allowed_scopes.join(', ')}</td><td><Badge v={s.status} /></td><td><form class="inline" method="post" action={`/admin/access/service-accounts/${s.id}/status`}><Csrf token={c.get('csrf')} /><input type="hidden" name="status" value={s.status === 'active' ? 'disabled' : 'active'} /><button class="secondary" type="submit">{s.status === 'active' ? 'Disable' : 'Enable'}</button></form></td></tr>)}
            </tbody></table></div>
            <details class="card"><summary>New service account</summary><form method="post" action="/admin/access/service-accounts"><Csrf token={c.get('csrf')} />
              <label>Name</label><input name="name" pattern="[a-z0-9][a-z0-9_.-]{1,63}" required /><label>Description</label><input name="description" />
              <fieldset><legend>Scope ceiling</legend>{myScopes.map((p) => <label><input type="checkbox" name="allowedScopes" value={p} /> {p}</label>)}</fieldset><button type="submit">Create</button></form></details>
            <h2>Roles</h2>
            <div class="table-wrap"><table><thead><tr><th>Role</th><th>Permissions</th></tr></thead><tbody>{roles.map((r) => <tr><td>{r.name}</td><td class="muted">{r.permissions}</td></tr>)}</tbody></table></div>
          </>
        ) : null}
      </>
    ),
  });
});

const list = (s: string | undefined) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
adminUi.post('/access/tokens', action(async (c, f) => {
  const t = await admins.createApiToken(c.get('deps').sql, c.get('deps').config, c.get('actor'), {
    name: f.name, serviceAccountId: strOrNull(f.serviceAccountId), scopes: list(f.scopes), expiresInDays: Number(f.expiresInDays || 30),
    allowedCidrs: list(f.allowedCidrs), rateLimitPerMinute: Number(f.rateLimitPerMinute || 120),
  });
  return render(c, { title: 'API token created', body: <div class="card"><h1>API token created</h1><p><b>Copy it now; it will never be shown again.</b> Store it in your password manager or macOS Keychain (see the runbook), not in shell history or dotfiles.</p><code class="secret">{t.token}</code><p>Scopes: {t.scopes.join(', ')} · expires {fmt(t.expiresAt)}</p><p><a href="/admin/access">Back</a></p></div> });
}));
adminUi.post('/access/tokens/:id/revoke', action(async (c) => (await admins.revokeApiToken(c.get('deps').sql, c.get('actor'), c.req.param('id')!, 'revoked in admin UI'), back(c, '/admin/access', 'Token revoked'))));
adminUi.post('/access/tokens/:id/rotate', action(async (c) => {
  const t = await admins.rotateApiToken(c.get('deps').sql, c.get('deps').config, c.get('actor'), c.req.param('id')!);
  return render(c, { title: 'Token rotated', body: <div class="card"><h1>Token rotated</h1><p>The old token is revoked. Copy the new one now:</p><code class="secret">{t.token}</code><p><a href="/admin/access">Back</a></p></div> });
}));
adminUi.post('/access/admins', action(async (c, f) => (await admins.inviteAdmin(c.get('deps').sql, c.get('actor'), { email: f.email, displayName: f.displayName, roles: list(f.roles) }, c.get('deps').config), back(c, '/admin/access', 'Administrator invited; they can now request a sign-in link'))));
adminUi.post('/access/admins/:id/roles', action(async (c, f) => (await admins.setAdminRoles(c.get('deps').sql, c.get('actor'), c.req.param('id')!, list(f.roles)), back(c, '/admin/access', 'Roles updated'))));
adminUi.post('/access/admins/:id/status', action(async (c, f) => {
  if (f.confirm?.trim() !== c.req.param('id')) throw new AppError('precondition_failed', 'Confirmation text did not match the administrator id');
  await admins.setAdminStatus(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.status as 'active');
  return back(c, '/admin/access', `Administrator ${f.status}`);
}));
adminUi.post('/access/admins/:id/reset-mfa', action(async (c, f) => {
  if (f.confirm?.trim() !== c.req.param('id')) throw new AppError('precondition_failed', 'Confirmation text did not match the administrator id');
  await admins.resetAdminTotp(c.get('deps').sql, c.get('actor'), c.req.param('id')!);
  return back(c, '/admin/access', 'Authenticator reset; sessions revoked');
}));
adminUi.post('/access/service-accounts', action(async (c, f) => (await admins.createServiceAccount(c.get('deps').sql, c.get('actor'), { name: f.name, description: f.description ?? '', allowedScopes: list(f.allowedScopes) }), back(c, '/admin/access', 'Service account created'))));
adminUi.post('/access/service-accounts/:id/status', action(async (c, f) => (await admins.setServiceAccountStatus(c.get('deps').sql, c.get('actor'), c.req.param('id')!, f.status as 'active'), back(c, '/admin/access', 'Updated'))));

// --------------------------------------------------------------------------------------------
// Audit
// --------------------------------------------------------------------------------------------

const auditFilters = (c: Ctx) => ({ resourceType: c.req.query('resourceType') || undefined, resourceId: c.req.query('resourceId') || undefined, actorId: c.req.query('actorId') || undefined, action: c.req.query('action') || undefined, outcome: c.req.query('outcome') || undefined, beforeId: c.req.query('beforeId') ? Number(c.req.query('beforeId')) : undefined, limit: 100 });
adminUi.get('/audit/export.json', async c => {
  if (!can(c, 'audit:read')) return render(c, { title: 'Audit export', body: <p>Missing permission audit:read.</p> }, 403);
  const rows = await listAudit(c.get('deps').sql, auditFilters(c));
  c.header('Content-Disposition', 'attachment; filename="audit-events.json"');
  return c.json({ filters: auditFilters(c), rows, nextBeforeId: rows.length === 100 ? rows.at(-1)!.id : null });
});
adminUi.get('/audit/:id', async c => {
  if (!can(c, 'audit:read')) return render(c, { title: 'Audit event', body: <p>Missing permission audit:read.</p> }, 403);
  const row = await getAuditEvent(c.get('deps').sql, Number(c.req.param('id')));
  if (!row) return render(c, { title: 'Audit event unavailable', body: <p>Event not found.</p> }, 404);
  return render(c, { title: `Audit event ${row.id}`, body: <section class="card"><h1>Event details</h1><pre class="detail-json" id="event-data">{JSON.stringify(row, null, 2)}</pre><div class="dialog-actions"><button type="button" data-copy-target="event-data">Copy event</button><span data-copy-status role="status"></span></div><p><a href="/admin/audit">Back to audit log</a></p></section> });
});

adminUi.get('/audit', async (c) => {
  if (!can(c, 'audit:read')) return render(c, { title: 'Audit', flash: { kind: 'err', text: 'Missing permission audit:read' }, body: <p /> }, 403);
  const rows = await listAudit(c.get('deps').sql, auditFilters(c));
  const last = rows[rows.length - 1];
  return render(c, {
    title: 'Audit log',
    body: (
      <>
        <h1>Audit log</h1>
        <form method="get" action="/admin/audit" class="row">
          {['resourceType', 'resourceId', 'actorId', 'action', 'outcome'].map((k) => <div><label for={k}>{k}</label><input id={k} name={k} value={c.req.query(k) ?? ''} /></div>)}<div><button type="submit">Filter</button></div></form>
        <p><a class="button secondary" href={`/admin/audit/export.json?${new URLSearchParams(c.req.query())}`}>Export this page (JSON)</a></p>
        <AuditTable rows={rows} />
        {last ? <p><a href={`/admin/audit?${new URLSearchParams({ ...Object.fromEntries(Object.entries(c.req.query()).filter(([k]) => k !== 'beforeId')), beforeId: String(last.id) })}`}>Older →</a></p> : null}
      </>
    ),
  });
});
