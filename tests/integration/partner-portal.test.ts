// The portal pages for both sides (#116), driven as a browser would.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import type { Actor } from '../../src/services/actor.ts';
import { grantEntitlements } from '../../src/services/entitlements.ts';
import { freshDatabase } from '../helpers/db.ts';
import { makeOffer, seedProduct, seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { type Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, signIn, submit, supply } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, config: Config, env: Env, url: string;
let a: Actor, health: string, mspA: string, mspB: string;
let lic: { direct: string; b: string };
const text = async (c: Client, path: string) => (await c.request(path)).text();
const give = async (customerId: string, sku = 'srv') => (await grantEntitlements(sql, config, superActor(), { customerId, offerSku: sku, reason: 'test' })).entitlements[0]!.licenseId;

beforeAll(async () => {
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  const p = await seedServerProduct(sql, config, superActor()), d = await seedProduct(sql, config, superActor());
  await makeOffer(sql, superActor(), 'srv', [{ editionPolicyId: p.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 5 }]);
  await makeOffer(sql, superActor(), 'dev', [{ editionPolicyId: d.editions.business, termType: 'perpetual', seatsPerUnit: 3 }]);
  const head = await person(sql, 'head@health.example');
  a = await person(sql, 'a@msp-a.example');
  health = await organisation(sql, 'Department of Health', head);
  mspA = await approvedPartner(sql, 'MSP Alpha', a);
  mspB = await approvedPartner(sql, 'MSP Beta', await person(sql, 'b@msp-b.example'));
  await sql`INSERT INTO partner_relationships (id, partner_id, customer_id) VALUES ('prl_b', ${mspB}, ${health})`;
  await sql`UPDATE partners SET support_email = 'help@msp-b.example' WHERE customer_id = ${mspB}`;
  lic = { direct: await give(health), b: await give(health, 'dev') };
  await supply(sql, lic.b, mspB);
});
afterAll(() => drop());

describe('from invitation to working together', () => {
  it('a partner needs its authenticator, then invites; the customer accepts for an organisation it manages', async () => {
    const plain = (await signIn(env, sql, config, a.label)).c;
    expect((await plain.request(`/portal/partner/${mspA}`)).headers.get('location')).toBe(`/portal/mfa?next=${encodeURIComponent(`/portal/partner/${mspA}`)}`);
    const { c } = await signIn(env, sql, config, a.label, { mfa: true });
    expect(await text(c, '/portal')).toContain('MSP Alpha (partner)');
    expect(await submit(c, `/portal/partner/${mspA}`, `/portal/partner/${mspA}/invitations`, { email: 'head@health.example', organisationName: 'Health' })).toMatch(/\?ok=Invitation sent/);

    const link = new URL((await lastEmail(sql, config, 'partner_invitation'))!.vars.inviteUrl!);
    const { to, c: h } = await signIn(env, sql, config, 'head@health.example', { mfa: true, next: link.pathname + link.search });
    // The visitor lands on the invitation, and its token is stored nowhere on the way.
    expect(to).toMatch(/^\/portal\/invitations/);
    const anon = await new (h.constructor as typeof Client)(env).request(link.pathname + link.search);
    expect(decodeURIComponent(anon.headers.get('location')!)).toBe('/portal/login?next=/portal/invitations');
    const invitations = await text(h, '/portal/invitations');
    expect(invitations).toContain('MSP Alpha');
    const id = /invitations\/(piv_[A-Z0-9]+)\/accept/i.exec(invitations)![1]!;
    const stranger = (await signIn(env, sql, config, 'other@else.example')).c;
    expect(await text(stranger, '/portal/invitations')).not.toContain('MSP Alpha');
    expect(await submit(stranger, '/portal/invitations', `/portal/invitations/${id}/accept`, { organisation: 'new', name: 'Mine', country: 'AU' })).toMatch(/err=/);
    expect(await submit(h, '/portal/invitations', `/portal/invitations/${id}/accept`, { organisation: health })).toMatch(/^\/portal\/access\?ok=/);
    expect(await text(c, `/portal/partner/${mspA}`)).toContain('Department of Health');
  });

  it('the partner sees only its reach, and never another supplier', async () => {
    const { c } = await signIn(env, sql, config, a.label, { mfa: true });
    const at = `/portal/partner/${mspA}/customers/${health}`;
    let html = await text(c, at);
    expect(html).not.toContain(lic.direct);
    expect(html).not.toContain(lic.b);
    expect(await submit(c, at, `${at}/access`, { scope: 'organisation', level: 'manage', reason: 'Yearly review' })).toMatch(/ok=Request sent/);

    const { c: h } = await signIn(env, sql, config, 'head@health.example');
    const page = await text(h, '/portal/access');
    const id = /grants\/(agr_[A-Z0-9]+)\/reject/i.exec(page)![1]!;
    expect(page).not.toMatch(/\/approve"/); // a code first
    expect(await submit(h, '/portal/access', `/portal/access/grants/${id}/approve`, { scope: 'organisation', level: 'view' })).toMatch(/err=.*authenticator/);
    await sql`UPDATE auth_sessions SET mfa_at = now() WHERE realm = 'customer'`;
    // Two ticked boxes arrive as the browser sends them: the same field twice.
    const other = await give(health);
    const form = new URLSearchParams([['_csrf', await h.csrfFrom('/portal/access')], ['scope', 'licence'], ['licenseIds', lic.b], ['licenseIds', other], ['level', 'view'], ['days', '30']]);
    const ok = await h.request(`/portal/access/grants/${id}/approve`, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: h.base } });
    expect(ok.headers.get('location')).toMatch(/ok=Access%20approved/);
    expect((await sql`SELECT license_id FROM access_grant_licences WHERE grant_id = ${id}`).map((r) => r.license_id).sort()).toEqual([lic.b, other].sort());

    html = await text(c, at);
    expect(html).toContain(lic.b);
    expect(html).not.toContain(lic.direct);
    expect(html).not.toMatch(/MSP Beta|help@msp-b/);
    expect(html).not.toMatch(/\/file"|rotate-key/); // view only
    expect(await submit(h, '/portal/access', `/portal/access/grants/${id}/revoke`)).toMatch(/ok=Access ended/);
    expect(await text(c, at)).not.toContain(lic.b);
  });

  it('customers see licences by supplier, the right support address, and no prices', async () => {
    const { c } = await signIn(env, sql, config, 'head@health.example');
    const html = await text(c, '/portal');
    expect(html).toMatch(/Bought directly from RePass Cloud[\s\S]*Supplied by MSP Beta/);
    expect(html).toContain('mailto:help@msp-b.example');
    expect(html).not.toMatch(/wholesale|discount/i);
    expect(await submit(c, '/portal/access', `/portal/access/${health}/units`, { name: 'Victoria' })).toMatch(/ok=/);
    const [unit] = await sql<{ id: string }[]>`SELECT id FROM organisation_units WHERE customer_id = ${health}`;
    expect(await submit(c, '/portal', `/portal/licenses/${lic.direct}/unit`, { unitId: unit!.id })).toMatch(/^\/portal\?ok=Region saved/);
    expect(await text(c, '/portal')).toMatch(/<option value="oun_[A-Z0-9]+" selected[^>]*>Victoria/i);
  });

  it('changing the address does not open another workspace', async () => {
    const { c } = await signIn(env, sql, config, a.label, { mfa: true });
    for (const path of [`/portal/partner/${mspB}`, `/portal/partner/${mspB}/customers/${health}`, `/portal/partner/${mspA}/customers/${mspB}`, `/portal/partner/${health}`])
      expect(decodeURIComponent((await c.request(path)).headers.get('location') ?? ''), path).toMatch(/^\/portal\?err=.*not found/i);
    expect(await submit(c, '/portal', `/portal/partner/${mspB}/invitations`, { email: 'x@y.example', organisationName: 'X' })).toMatch(/err=.*not found/i);
    expect(await submit(c, '/portal', `/portal/access/${health}/units`, { name: 'Mine' })).toMatch(/err=.*not found/i);
    expect(await submit(c, '/portal', `/portal/access/${health}/supplied/prl_b`, { level: 'none' })).toMatch(/err=.*not found/i);
    expect(await submit(c, '/portal', `/portal/licenses/${lic.direct}/unit`, { unitId: '' })).toMatch(/err=.*not found/i);
  });

  it('while the programme is off there is no trace of it', async () => {
    const off = { ...env, PARTNERS_ENABLED: 'false' };
    const { c } = await signIn(off, sql, config, a.label, { mfa: true });
    expect(await text(c, '/portal')).not.toMatch(/Partners and access|\(partner\)/);
    for (const path of [`/portal/partner/${mspA}`, '/portal/access', '/portal/invitations']) expect((await c.request(path)).headers.get('location')).toBe('/portal');
    expect((await c.request(`/portal/partner/${mspA}/invitations`, { method: 'POST', form: { _csrf: await c.csrfFrom('/portal'), email: 'x@y.example', organisationName: 'X' } })).headers.get('location')).toBe('/portal');
    const [before] = await sql<{ unit_id: string | null }[]>`SELECT e.unit_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${lic.direct}`;
    expect(before!.unit_id).not.toBeNull();
    const { c: h } = await signIn(off, sql, config, 'head@health.example');
    await submit(h, '/portal', `/portal/licenses/${lic.direct}/unit`, { unitId: '' });
    expect((await sql`SELECT e.unit_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${lic.direct}`)[0]).toEqual(before);
  });
});
