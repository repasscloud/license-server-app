// Applying, being approved, and accepting agreements (#117).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config, Env } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { requirePartner } from '../../src/services/access.ts';
import type { Actor } from '../../src/services/actor.ts';
import { addMember } from '../../src/services/customers.ts';
import * as partners from '../../src/services/partners.ts';
import { freshDatabase } from '../helpers/db.ts';
import { superActor, testConfig } from '../helpers/fixtures.ts';
import { bootstrapAdminToken, Client, httpEnv } from '../helpers/http.ts';
import { lastEmail, organisation, person, signIn, submit } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, config: Config, env: Env;
let kim: Actor;
const text = async (c: Client, path: string) => (await c.request(path)).text();
const application = { kind: 'reseller', supportEmail: 'Help@Kim.example', about: 'We look after government IT.' };
const applied = async (name: string, who: Actor, kind = 'reseller') => (await partners.applyAsPartner(sql, config, who, { create: { name, country: 'AU' } }, { ...application, kind })).partnerId;
const publish = async (kind: string) => partners.publishAgreement(sql, config, superActor(), (await partners.listAgreements(sql, superActor())).find((a) => a.kind === kind && a.status === 'draft')!.id);

beforeAll(async () => {
  let url: string;
  ({ sql, drop, url } = await freshDatabase());
  const t = testConfig({ PARTNERS_ENABLED: 'true' });
  config = t.config; env = httpEnv(url, { ...t.env, MAIL_TRANSPORT: 'disabled' });
  kim = await person(sql, 'kim@kim.example');
});
afterAll(() => drop());

describe('templates', () => {
  it('there is one draft for each kind, with the agreed ranges and refund rule', async () => {
    const all = await partners.listAgreements(sql, superActor());
    expect(all.map((a) => [a.kind, a.version, a.status])).toEqual([['referral', 1, 'draft'], ['reseller', 1, 'draft'], ['sales', 1, 'draft']]);
    const body = (k: string) => all.find((a) => a.kind === k)!.body;
    expect(body('referral')).toMatch(/between 10% and 15%/);
    expect(body('sales')).toMatch(/between 20% and 30%/);
    expect(body('reseller')).toMatch(/between 25% and 40%[\s\S]*Within 7 days/);
    for (const k of ['referral', 'sales', 'reseller']) expect(body(k)).toMatch(/Australian Consumer Law/);
  });
});

describe('from application to a working account', () => {
  it('runs through the pages: apply, approve, accept, work, and accept again after an update', async () => {
    const { c } = await signIn(env, sql, config, kim.label, { mfa: true });
    expect(await submit(c, '/portal/partner-application', '/portal/partner-application', { organisation: 'new', name: 'Kim IT', country: 'AU', taxId: '11 222 333 444', website: 'javascript:alert(1)', ...application })).toMatch(/err=.*full web address/);
    const to = await submit(c, '/portal/partner-application', '/portal/partner-application', { organisation: 'new', name: 'Kim IT', country: 'AU', taxId: '11 222 333 444', website: 'https://kim.example', ...application });
    const id = /partner\/(cus_[^?]+)\?ok=/.exec(to)![1]!;
    expect((await lastEmail(sql, config, 'partner_application'))).toMatchObject({ to: config.supportEmail, vars: { organisationName: 'Kim IT', kindText: 'Authorised Reseller' } });
    expect(await text(c, `/portal/partner/${id}`)).toMatch(/We are reviewing your application/);

    await expect(partners.decidePartner(sql, config, superActor(), id, { decision: 'approve', reason: 'Checked' })).rejects.toThrow(/Publish the Authorised Reseller agreement first/);
    await publish('reseller');
    await partners.decidePartner(sql, config, superActor(), id, { decision: 'approve', reason: 'Checked' });
    expect(await lastEmail(sql, config, 'partner_decision')).toMatchObject({ to: kim.label, vars: { decision: 'approved' } });

    // Every page leads to the agreement, and the services refuse as well.
    for (const p of [`/portal/partner/${id}`, `/portal/partner/${id}/customers/x`]) expect((await c.request(p)).headers.get('location')).toBe(`/portal/partner/${id}/agreement`);
    await expect(requirePartner(sql, kim, id, ['owner'])).rejects.toThrow(/Accept the current partner agreement/);
    const at = `/portal/partner/${id}/agreement`;
    const agreementId = /name="agreementId" value="([^"]+)"/.exec(await text(c, at))![1]!;
    expect(await submit(c, at, at, { agreementId, name: 'Kim Lee' })).toMatch(/err=Tick the box/);
    expect(await submit(c, at, at, { agreementId, agree: 'yes', name: 'Kim Lee' })).toMatch(/ok=Thank you/);
    expect(await text(c, `/portal/partner/${id}`)).toMatch(/Invite a customer/);
    expect((await partners.getPartner(sql, superActor(), id)).acceptances).toMatchObject([{ version: 1, accepted_name: 'Kim Lee', accepted_email: 'kim@kim.example' }]);

    // An update stops the same, still open, session until it is accepted.
    const body = (await partners.listAgreements(sql, superActor())).find((a) => a.id === agreementId)!.body;
    const draft = await partners.saveAgreementDraft(sql, superActor(), 'reseller', { title: 'Authorised Reseller Agreement', body: `${body}\n\n## 15. New\nMore.` });
    await expect(partners.publishAgreement(sql, config, superActor(), draft.agreementId)).rejects.toThrow(/Say what changed/);
    expect((await partners.saveAgreementDraft(sql, superActor(), 'reseller', { title: 'Authorised Reseller Agreement', body: `${body}\n\n## 15. New\nMore.`, changes: 'Added section 15.' })).version).toBe(2);
    expect((await c.request(`/portal/partner/${id}`)).status).toBe(200); // a draft changes nothing
    await partners.publishAgreement(sql, config, superActor(), draft.agreementId);
    expect(await lastEmail(sql, config, 'partner_agreement_updated')).toMatchObject({ to: kim.label, vars: { changes: 'Added section 15.' } });
    expect((await c.request(`/portal/partner/${id}`)).headers.get('location')).toBe(at);
    expect(await submit(c, at, at, { agreementId, agree: 'yes', name: 'Kim Lee' })).toMatch(/err=This agreement was updated/); // the old page
    expect(await submit(c, at, at, { agreementId: draft.agreementId, agree: 'yes', name: 'Kim Lee' })).toMatch(/ok=/);
    expect((await partners.getPartner(sql, superActor(), id)).acceptances.map((a) => a.version)).toEqual([2, 1]);
  });

  it('only the partner\'s own managers accept, with a code, and only while approved', async () => {
    const id = await applied('Team Co', kim);
    const [{ id: cur } = { id: '' }] = await sql<{ id: string }[]>`SELECT current_partner_agreement('reseller') AS id`;
    await expect(partners.acceptAgreement(sql, config, kim, id, cur, 'Kim Lee')).rejects.toThrow(/not active/);
    await partners.decidePartner(sql, config, superActor(), id, { decision: 'approve', reason: 'Checked' });
    const member = await person(sql, 'member@kim.example'), other = await person(sql, 'other@else.example');
    await addMember(sql, superActor(), id, member.label, 'member');
    await expect(partners.acceptAgreement(sql, config, member, id, cur, 'Mem Ber')).rejects.toThrow(/not found/i);
    await expect(partners.acceptAgreement(sql, config, other, id, cur, 'Oth Er')).rejects.toThrow(/not found/i);
    await expect(partners.acceptAgreement(sql, config, { ...kim, mfaAt: null }, id, cur, 'Kim Lee')).rejects.toThrow(/code/);
    await partners.acceptAgreement(sql, config, kim, id, cur, 'Kim Lee');
    await partners.acceptAgreement(sql, config, kim, id, cur, 'Kim Lee'); // twice is once
    expect(await requirePartner(sql, member, id, ['member'])).toMatchObject({ kind: 'reseller' });
    // Another kind of partnership has its own agreement.
    await publish('sales');
    await partners.updatePartner(sql, superActor(), id, { kind: 'sales' });
    await expect(requirePartner(sql, kim, id, ['owner'])).rejects.toThrow(/Accept the current/);
  });

  it('what was agreed can never change', async () => {
    await expect(sql`UPDATE partner_agreements SET body = repeat('x', 200) WHERE status = 'published'`).rejects.toThrow(/cannot change/);
    await expect(sql`UPDATE partner_agreement_acceptances SET accepted_name = 'Someone'`).rejects.toThrow(/cannot change/);
    await expect(sql`DELETE FROM partner_agreement_acceptances`).rejects.toThrow(/cannot change/);
  });

  it('applies once, may apply again after a refusal, and only for an organisation the person manages', async () => {
    const id = await applied('Again Co', kim);
    await expect(partners.applyAsPartner(sql, config, kim, { customerId: id }, application)).rejects.toThrow(/already applied/);
    await partners.decidePartner(sql, config, superActor(), id, { decision: 'reject', reason: 'Not yet' });
    await partners.applyAsPartner(sql, config, kim, { customerId: id }, { ...application, kind: 'referral' });
    expect(await partners.getPartner(sql, superActor(), id)).toMatchObject({ status: 'applied', kind: 'referral', support_email: 'help@kim.example' });
    const theirs = await organisation(sql, 'Theirs', await person(sql, 'they@else.example'));
    await expect(partners.applyAsPartner(sql, config, kim, { customerId: theirs }, application)).rejects.toThrow(/not found/i);
  });
});

describe('staff', () => {
  it('need the right permission, and a fresh code to let anyone in but not to stop them', async () => {
    const id = await applied('Staff Co', kim);
    const reader: Actor = { ...superActor(), permissions: new Set(['partners:read']) };
    const stale: Actor = { ...superActor(), mfaAt: new Date(Date.now() - 20 * 60_000) };
    await expect(partners.decidePartner(sql, config, reader, id, { decision: 'approve', reason: 'x y z' })).rejects.toThrow(/permission/);
    await expect(partners.decidePartner(sql, config, kim, id, { decision: 'approve', reason: 'x y z' })).rejects.toThrow(/permission/);
    await expect(partners.decidePartner(sql, config, stale, id, { decision: 'approve', reason: 'x y z' })).rejects.toThrow(/step-up/);
    await partners.decidePartner(sql, config, superActor(), id, { decision: 'approve', reason: 'x y z' });
    expect(await partners.decidePartner(sql, config, stale, id, { decision: 'suspend', reason: 'Complaint' })).toMatchObject({ status: 'suspended' });
    await expect(partners.decidePartner(sql, config, superActor(), id, { decision: 'approve', reason: 'x y z' })).rejects.toThrow(/suspended/);
  });

  it('can do the same through the API', async () => {
    const id = await applied('Api Co', kim);
    const { token } = await bootstrapAdminToken(sql, config, ['partners:read', 'partners:manage']);
    const api = new Client(env);
    expect((await (await api.request(`/api/admin/v1/partners/${id}`, { token })).json() as { status: string }).status).toBe('applied');
    const res = await api.request(`/api/admin/v1/partners/${id}/decision`, { method: 'POST', token, json: { decision: 'approve', reason: 'Checked' }, headers: { 'idempotency-key': 'approve-api-co' } });
    expect(res.status, await res.clone().text()).toBe(200);
    // A token that may only manage partners still learns that its change was made.
    const { token: manage } = await bootstrapAdminToken(sql, config, ['partners:manage']);
    const patched = await api.request(`/api/admin/v1/partners/${id}`, { method: 'PATCH', token: manage, json: { supportEmail: 'New@api.example' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect(await patched.json()).toMatchObject({ partnerId: id, kind: 'reseller', supportEmail: 'new@api.example' });
    const { token: weak } = await bootstrapAdminToken(sql, config, ['customers:read']);
    expect((await api.request('/api/admin/v1/partners', { token: weak })).status).toBe(403);
  });
});
