// What a partner may see and do (#115): its own supplied licences, plus exactly what the customer approved.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { totpAt, base32Decode, currentStep } from '../../src/auth/totp.ts';
import type { Config, Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import * as access from '../../src/services/access.ts';
import type { Actor } from '../../src/services/actor.ts';
import { addMember, updateCustomer } from '../../src/services/customers.ts';
import { grantEntitlements } from '../../src/services/entitlements.ts';
import * as grants from '../../src/services/grants.ts';
import { resetPortalTotp } from '../../src/services/human-auth.ts';
import * as licensing from '../../src/services/licensing.ts';
import * as orgs from '../../src/services/organisations.ts';
import { freshDatabase } from '../helpers/db.ts';
import { makeOffer, seedProduct, seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { Client, httpEnv } from '../helpers/http.ts';
import { approvedPartner, lastEmail, organisation, person, supply } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, config: Config, env: Env;
let head: Actor, a: Actor, b: Actor, stranger: Actor;
let health: string, mspA: string, mspB: string, vic: string, wa: string;
let lic: { direct: string; a: string; b: string; wa: string; device: string };
const levels = async (who: Actor) => Object.fromEntries(await Promise.all(Object.entries(lic).map(async ([k, id]) => [k, await access.licenceAccess(sql, who, id, 'view').then((r) => r.level, () => 0)])));

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(url, t.env);
  const s = superActor();
  const p = await seedServerProduct(sql, config, s), d = await seedProduct(sql, config, s);
  await makeOffer(sql, s, 'srv', [{ editionPolicyId: p.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 5 }]);
  await makeOffer(sql, s, 'dev', [{ editionPolicyId: d.editions.business, termType: 'perpetual', seatsPerUnit: 3 }]);
  [head, a, b, stranger] = [await person(sql, 'head@health.example'), await person(sql, 'a@msp-a.example'), await person(sql, 'b@msp-b.example'), await person(sql, 's@else.example')];
  health = await organisation(sql, 'Department of Health', head);
  [mspA, mspB] = [await approvedPartner(sql, 'MSP A', a), await approvedPartner(sql, 'MSP B', b)];
  for (const [m, id] of [[mspA, 'prl_a'], [mspB, 'prl_b']] as const) await sql`INSERT INTO partner_relationships (id, partner_id, customer_id) VALUES (${id}, ${m}, ${health})`;
  [vic, wa] = [(await orgs.createUnit(sql, head, health, 'Victoria')).unitId, (await orgs.createUnit(sql, head, health, 'WA')).unitId];
  const give = async (sku = 'srv') => (await grantEntitlements(sql, config, s, { customerId: health, offerSku: sku, reason: 'test' })).entitlements[0]!.licenseId;
  lic = { direct: await give(), a: await give(), b: await give(), wa: await give(), device: await give('dev') };
  await supply(sql, lic.a, mspA); await supply(sql, lic.b, mspB);
  await orgs.setLicenceUnit(sql, head, lic.direct, vic); await orgs.setLicenceUnit(sql, head, lic.wa, wa);
});
beforeEach(async () => {
  await sql`UPDATE access_grants SET status = 'revoked' WHERE status IN ('active', 'requested')`;
  await sql`UPDATE partner_relationships SET supplied_access = 'manage'`;
});
afterAll(() => drop());

const ask = (who: Actor, partner: string, over: Record<string, unknown> = {}) => grants.requestAccess(sql, config, who, partner, health, { scope: 'organisation', level: 'manage', reason: 'We look after it', ...over });

describe('without any approval', () => {
  it('a partner reaches only what it supplied; the customer reaches everything; nobody else anything', async () => {
    expect(await levels(a)).toEqual({ direct: 0, a: 3, b: 0, wa: 0, device: 0 });
    expect(await levels(b)).toEqual({ direct: 0, a: 0, b: 3, wa: 0, device: 0 });
    expect(await levels(head)).toEqual({ direct: 3, a: 3, b: 3, wa: 3, device: 3 });
    expect(await levels(stranger)).toEqual({ direct: 0, a: 0, b: 0, wa: 0, device: 0 });
  });

  it('a partner needs an authenticator code; its billing staff see but do not touch', async () => {
    expect(await levels({ ...a, mfaAt: null })).toMatchObject({ a: 0 });
    expect(await levels({ ...a, partnersOff: true })).toMatchObject({ a: 0 });
    const clerk = await person(sql, 'clerk@msp-a.example');
    await addMember(sql, superActor(), mspA, clerk.label, 'billing');
    await expect(access.licenceAccess(sql, clerk, lic.a, 'download')).rejects.toThrow(/not found/i);
    expect(await levels(clerk)).toMatchObject({ a: 1, b: 0 });
  });

  it('the services refuse too, not only the pages', async () => {
    for (const who of [b, stranger]) {
      await expect(licensing.licenseFileForDownload(sql, config, who, lic.a)).rejects.toThrow(/not found/i);
      await expect(licensing.revealActivationKey(sql, config, who, lic.device)).rejects.toThrow(/not found/i);
      await expect(licensing.rotateActivationKey(sql, config, who, lic.device)).rejects.toThrow(/not found/i);
      await expect(addMember(sql, who, health, 'x@y.example', 'admin')).rejects.toThrow(/not found/i);
    }
    expect((await licensing.licenseFileForDownload(sql, config, a, lic.a)).envelope).toBeTruthy();
    expect((await sql<{ detail: { partnerId?: string } }[]>`SELECT detail FROM audit_events WHERE action = 'license.downloaded' ORDER BY id DESC LIMIT 1`)[0]!.detail.partnerId).toBe(mspA);
  });

  it('the customer can narrow or stop what a partner does with its own supplied licences', async () => {
    await grants.setSuppliedAccess(sql, { ...head, mfaAt: null }, health, 'prl_a', 'view');
    expect(await levels(a)).toMatchObject({ a: 1 });
    await grants.setSuppliedAccess(sql, { ...head, mfaAt: null }, health, 'prl_a', 'none');
    expect(await levels(a)).toMatchObject({ a: 0 });
    await expect(grants.setSuppliedAccess(sql, { ...head, mfaAt: null }, health, 'prl_a', 'manage')).rejects.toThrow(/authenticator/);
    await expect(grants.setSuppliedAccess(sql, a, health, 'prl_a', 'manage')).rejects.toThrow(/not found/i);
  });
});

describe('asking for more', () => {
  it('a request gives nothing until a manager approves it with an authenticator code', async () => {
    const { grantId } = await ask(a, mspA);
    expect(await levels(a)).toMatchObject({ direct: 0 });
    expect((await lastEmail(sql, config, 'access_requested'))!).toMatchObject({ to: head.label, vars: { partnerName: 'MSP A' } });
    const all = { scope: 'organisation', level: 'manage' };
    await expect(grants.approveAccess(sql, config, a, grantId, all)).rejects.toThrow(/not found/i);
    await expect(grants.approveAccess(sql, config, { ...head, mfaAt: null }, grantId, all)).rejects.toThrow(/authenticator/);
    await expect(grants.approveAccess(sql, config, { ...head, mfaAt: new Date(Date.now() - 16 * 60_000) }, grantId, all)).rejects.toThrow(/authenticator/);
    await grants.approveAccess(sql, config, head, grantId, all);
    expect(await levels(a)).toEqual({ direct: 3, a: 3, b: 3, wa: 3, device: 3 });
    expect(await levels(b)).toMatchObject({ direct: 0, a: 0 });
    // Running the whole organisation still shows no invoice and no membership.
    await expect(access.requireMembership(sql, a, health, access.BILLING)).rejects.toThrow(/not found/i);
    await grants.revokeAccess(sql, config, head, grantId, 'done');
    expect(await levels(a)).toMatchObject({ direct: 0, a: 3, b: 0 });
  });

  it('the customer decides the region, the licences and the level', async () => {
    const one = await ask(a, mspA, { scope: 'unit' });
    await expect(grants.approveAccess(sql, config, head, one.grantId, { scope: 'unit', unitId: 'oun_nope', level: 'view' })).rejects.toThrow(/not found/i);
    await grants.approveAccess(sql, config, head, one.grantId, { scope: 'unit', unitId: vic, level: 'support' });
    expect(await levels(a)).toEqual({ direct: 2, a: 3, b: 0, wa: 0, device: 0 });
    const two = await ask(b, mspB, { scope: 'licence' });
    await expect(grants.approveAccess(sql, config, head, two.grantId, { scope: 'licence', licenseIds: [], level: 'view' })).rejects.toThrow();
    await grants.approveAccess(sql, config, head, two.grantId, { scope: 'licence', licenseIds: [lic.wa, lic.device], level: 'view' });
    expect(await levels(b)).toEqual({ direct: 0, a: 0, b: 3, wa: 1, device: 1 });
    await expect(licensing.licenseFileForDownload(sql, config, b, lic.wa)).rejects.toThrow(/not found/i);
  });

  it('ends by itself, and cannot be approved twice, after refusal, or for another organisation', async () => {
    const { grantId } = await ask(a, mspA);
    await grants.approveAccess(sql, config, head, grantId, { scope: 'organisation', level: 'view', days: 7 });
    expect(await levels(a)).toMatchObject({ direct: 1 });
    await sql`UPDATE access_grants SET expires_at = now() - interval '1 second' WHERE id = ${grantId}`;
    expect(await levels(a)).toMatchObject({ direct: 0 });
    await expect(grants.approveAccess(sql, config, head, grantId, { scope: 'organisation', level: 'manage' })).rejects.toThrow(/already/);
    const no = await ask(a, mspA);
    await grants.rejectAccess(sql, config, head, no.grantId);
    await expect(grants.approveAccess(sql, config, head, no.grantId, { scope: 'organisation', level: 'manage' })).rejects.toThrow(/already/);
    await expect(grants.rejectAccess(sql, config, stranger, no.grantId)).rejects.toThrow(/not found/i);
    const elsewhere = await organisation(sql, 'Elsewhere', stranger);
    await expect(grants.requestAccess(sql, config, a, mspA, elsewhere, { scope: 'organisation', level: 'view', reason: 'please' })).rejects.toThrow(/not found/i);
  });

  it('suspending a partner or disabling the customer stops everything at once', async () => {
    await sql`UPDATE partners SET status = 'suspended' WHERE customer_id = ${mspA}`;
    expect(await levels(a)).toMatchObject({ a: 0 });
    await sql`UPDATE partners SET status = 'approved' WHERE customer_id = ${mspA}`;
    await updateCustomer(sql, superActor(), health, { status: 'disabled' });
    expect(await levels(a)).toMatchObject({ a: 0 });
    expect(await levels(head)).toEqual({ direct: 0, a: 0, b: 0, wa: 0, device: 0 });
    await updateCustomer(sql, superActor(), health, { status: 'active' });
  });
});

describe('the portal', () => {
  async function signIn(email: string) {
    const c = new Client(env);
    const csrf = await c.csrfFrom('/portal/login');
    await c.request('/portal/login', { method: 'POST', form: { _csrf: csrf, email } });
    const link = new URL((await lastEmail(sql, config, 'customer_login'))!.vars.loginUrl!);
    const res = await c.request('/portal/auth/verify', { method: 'POST', form: { _csrf: await c.csrfFrom(link.pathname + link.search), token: link.searchParams.get('token')! } });
    return { c, to: res.headers.get('location') };
  }

  it('a disabled customer cannot use an old link to a licence, an invoice or its members', async () => {
    const { c } = await signIn(head.label);
    const file = () => c.request(`/portal/licenses/${lic.direct}/file`);
    expect((await file()).status).toBe(200);
    await updateCustomer(sql, superActor(), health, { status: 'disabled' });
    expect((await file()).headers.get('location')).toMatch(/err=Licen/);
    const add = await c.request(`/portal/customers/${health}/members`, { method: 'POST', form: { _csrf: await c.csrfFrom('/portal'), email: 'new@health.example', role: 'admin' } });
    expect(add.headers.get('location')).toMatch(/err=/);
    expect(await sql`SELECT 1 FROM portal_users WHERE email = 'new@health.example'`).toHaveLength(0);
    await updateCustomer(sql, superActor(), health, { status: 'active' });
  });

  it('an authenticator is optional until set up, then needed at every sign-in', async () => {
    const first = await signIn(a.label);
    expect(first.to).toBe('/portal');
    const csrf = await first.c.csrfFrom('/portal');
    const seenBefore = /data-secret="([A-Z2-7]+)"/.exec(await (await first.c.request('/portal/mfa')).text())![1]!;
    const page = await (await first.c.request('/portal/mfa')).text();
    expect(page).not.toContain(seenBefore); // a key someone saw earlier is worthless
    const secret = base32Decode(/data-secret="([A-Z2-7]+)"/.exec(page)![1]!);
    const code = await totpAt(secret, currentStep());
    const wrong = await first.c.request('/portal/mfa', { method: 'POST', form: { _csrf: csrf, code: code === '000000' ? '111111' : '000000' } });
    expect(wrong.status).toBe(401);
    expect((await first.c.request('/portal/mfa', { method: 'POST', form: { _csrf: csrf, code } })).status).toBe(303);
    const [u] = await sql<{ totp_secret_ciphertext: Uint8Array }[]>`SELECT totp_secret_ciphertext FROM portal_users WHERE id = ${a.id}`;
    expect(Buffer.from(u!.totp_secret_ciphertext).includes(Buffer.from(secret))).toBe(false);

    const second = await signIn(a.label);
    // The email link alone opens nothing, and the store does not treat the visitor as signed in.
    expect((await second.c.request('/portal')).headers.get('location')).toMatch(/^\/portal\/mfa/);
    expect((await second.c.request(`/portal/licenses/${lic.a}/file`)).headers.get('location')).toMatch(/^\/portal\/mfa/);
    expect(await (await second.c.request('/portal/mfa')).text()).not.toMatch(/data-secret/);
    const replay = await second.c.request('/portal/mfa', { method: 'POST', form: { _csrf: await second.c.csrfFrom('/portal/mfa'), code } });
    expect(replay.status).toBe(401);
    const next = await totpAt(secret, currentStep() + 1);
    expect((await second.c.request('/portal/mfa', { method: 'POST', form: { _csrf: await second.c.csrfFrom('/portal/mfa'), code: next } })).headers.get('location')).toBe('/portal');
    expect((await second.c.request(`/portal/licenses/${lic.a}/file`)).status).toBe(200);

    // Lost phone: support clears it, every session ends, and it can be set up again.
    await expect(resetPortalTotp(sql, a, a.id!)).rejects.toThrow();
    await resetPortalTotp(sql, superActor(), a.id!);
    expect((await second.c.request('/portal')).headers.get('location')).toMatch(/login/);
    expect((await signIn(a.label)).to).toBe('/portal');
  });
});
