// One person, several organisations, several suppliers (#114). Matching an email address never
// gives anyone authority, and existing customers and licences are untouched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.ts';
import type { Sql } from '../../src/db/client.ts';
import { StripeClient } from '../../src/integrations/stripe.ts';
import { createCustomer, resolveStoreCustomer } from '../../src/services/customers.ts';
import { grantEntitlements, replaceLicense } from '../../src/services/entitlements.ts';
import * as orgs from '../../src/services/organisations.ts';
import { ensureStripeCustomer } from '../../src/services/stripe-sync.ts';
import { freshDatabase } from '../helpers/db.ts';
import { FakeStripe } from '../helpers/fake-providers.ts';
import { makeOffer, seedServerProduct, superActor, testConfig } from '../helpers/fixtures.ts';
import { approvedPartner, lastEmail, organisation, person, tokenIn } from '../helpers/partners.ts';

let sql: Sql, drop: () => Promise<void>, config: Config;
beforeAll(async () => { ({ sql, drop } = await freshDatabase()); ({ config } = testConfig({ PARTNERS_ENABLED: 'true' })); });
afterAll(() => drop());

const invite = async (biz: Awaited<ReturnType<typeof person>>, partnerId: string, email: string, organisationName = 'Department of Health') => {
  const r = await orgs.inviteCustomer(sql, config, biz, partnerId, { email, organisationName });
  return { ...r, token: tokenIn((await lastEmail(sql, config, 'partner_invitation'))!.vars.inviteUrl!) };
};

describe('organisations', () => {
  it('one email can run several organisations; the store keeps using the first', async () => {
    const jo = await person(sql, 'jo@health.example');
    const first = await sql.begin((tx) => resolveStoreCustomer(tx, jo, { email: jo.label, name: 'Jo', organisation: { businessName: 'Health', country: 'AU', businessIdentifier: null } }));
    const second = await orgs.createOrganisation(sql, jo, { name: 'Health Labs', country: 'AU' });
    expect(second.customerId).not.toBe(first);
    expect(await sql.begin((tx) => resolveStoreCustomer(tx, jo, { email: jo.label, name: 'Jo', organisation: null }))).toBe(first);
    expect((await sql`SELECT role FROM customer_members WHERE portal_user_id = ${jo.id}`).map((r) => r.role)).toEqual(['owner', 'owner']);
    await expect(createCustomer(sql, superActor(), { kind: 'individual', displayName: 'Jo', billingEmail: jo.label })).rejects.toThrow(/already exists/);
  });

  it('organisations that share an email never share a Stripe customer', async () => {
    const fake = await new FakeStripe('whsec_x').start();
    try {
      const stripe = new StripeClient({ secretKey: 'sk_test_fake', apiVersion: 'x', baseUrl: fake.url });
      const ids = (await sql<{ id: string }[]>`SELECT id FROM customers WHERE billing_email = 'jo@health.example' ORDER BY store_default`).map((r) => r.id);
      const [other, main] = [await ensureStripeCustomer(sql, stripe, ids[0]!), await ensureStripeCustomer(sql, stripe, ids[1]!)];
      expect(other).not.toBe(main);
    } finally { await fake.stop(); }
  });

  it('regions belong to one organisation, and only its managers may change them', async () => {
    const [jo, al] = [await person(sql, 'jo2@health.example'), await person(sql, 'al@other.example')];
    const [health, other] = [await organisation(sql, 'Health', jo), await organisation(sql, 'Other', al)];
    const vic = await orgs.createUnit(sql, jo, health, 'Victoria');
    await expect(orgs.createUnit(sql, jo, health, ' victoria ')).rejects.toThrow(/already/);
    await expect(orgs.createUnit(sql, al, health, 'Tasmania')).rejects.toThrow(/not found/i);
    const p = await seedServerProduct(sql, config, superActor());
    await makeOffer(sql, superActor(), 'reg-biz', [{ editionPolicyId: p.editions.business, termType: 'perpetual', concurrentUsersPerUnit: 5 }]);
    const g = await grantEntitlements(sql, config, superActor(), { customerId: health, offerSku: 'reg-biz', reason: 'test' });
    const id = g.entitlements[0]!.licenseId;
    await orgs.setLicenceUnit(sql, jo, id, vic.unitId);
    const foreign = await orgs.createUnit(sql, al, other, 'North');
    await expect(orgs.setLicenceUnit(sql, jo, id, foreign.unitId)).rejects.toThrow(/not found/i);
    await expect(orgs.setLicenceUnit(sql, al, id, foreign.unitId)).rejects.toThrow(/not found/i);
    await expect(sql`UPDATE entitlements SET unit_id = ${foreign.unitId} WHERE id = ${g.entitlements[0]!.entitlementId}`).rejects.toThrow();
  });

  it('an upgraded licence keeps its supplier and region', async () => {
    const [biz, liv] = [await person(sql, 'y@biz.example'), await person(sql, 'liv@up.example')];
    const partner = await approvedPartner(sql, 'Up IT', biz), org = await organisation(sql, 'Up', liv);
    const unit = await orgs.createUnit(sql, liv, org, 'West');
    const g = await grantEntitlements(sql, config, superActor(), { customerId: org, offerSku: 'reg-biz', reason: 'test' });
    // Only an insert can name the supplier, so copy the row the way a partner order will create it.
    await sql`ALTER TABLE entitlements DISABLE TRIGGER entitlements_supplier_immutable`;
    await sql`UPDATE entitlements SET supplied_by = ${partner}, unit_id = ${unit.unitId} WHERE id = ${g.entitlements[0]!.entitlementId}`;
    await sql`ALTER TABLE entitlements ENABLE TRIGGER entitlements_supplier_immutable`;
    const r = await replaceLicense(sql, config, superActor(), g.entitlements[0]!.licenseId, { offerSku: 'reg-biz', reason: 'upgrade' });
    expect(await sql`SELECT supplied_by, unit_id FROM entitlements e JOIN licenses l ON l.entitlement_id = e.id WHERE l.id = ${r.licenseId}`).toMatchObject([{ supplied_by: partner, unit_id: unit.unitId }]);
  });

  it('who supplied a licence can never be rewritten, and a licence without a partner is direct', async () => {
    const [e] = await sql<{ id: string; supplied_by: string | null }[]>`SELECT id, supplied_by FROM entitlements LIMIT 1`;
    expect(e!.supplied_by).toBeNull();
    const biz = await approvedPartner(sql, 'Biz IT', await person(sql, 'x@biz.example'));
    await expect(sql`UPDATE entitlements SET supplied_by = ${biz} WHERE id = ${e!.id}`).rejects.toThrow(/immutable/);
  });
});

describe('inviting a customer', () => {
  it('links nothing until the invited person accepts for an organisation they manage', async () => {
    const [biz, kim, eve] = [await person(sql, 'owner@bizit.example'), await person(sql, 'kim@dept.example'), await person(sql, 'eve@dept.example')];
    const partner = await approvedPartner(sql, 'Biz IT Solutions', biz);
    const dept = await organisation(sql, 'Department', kim);
    const evil = await organisation(sql, 'Evil', eve);
    const i = await invite(biz, partner, 'Kim@Dept.example ');
    // The same address already owns an organisation: that alone gives the partner nothing, and it is not told.
    expect(await sql`SELECT 1 FROM partner_relationships WHERE partner_id = ${partner}`).toHaveLength(0);
    expect(JSON.stringify(i)).not.toContain(dept);
    expect(await sql`SELECT 1 FROM partner_invitations WHERE encode(token_hash, 'escape') LIKE ${'%' + i.token + '%'}`).toHaveLength(0);
    // A leaked link is useless to anyone else, and nobody can offer an organisation they do not manage.
    await expect(orgs.acceptInvitation(sql, config, eve, i.token, { customerId: evil })).rejects.toThrow(/another address/);
    await expect(orgs.acceptInvitation(sql, config, kim, i.token, { customerId: evil })).rejects.toThrow(/not found/i);
    const seen = await orgs.viewInvitation(sql, config, kim, i.token);
    expect(seen).toMatchObject({ partnerName: 'Biz IT Solutions', organisations: [{ customerId: dept, name: 'Department' }] });
    await orgs.acceptInvitation(sql, config, kim, i.token, { customerId: dept });
    expect(await sql`SELECT customer_id, status FROM partner_relationships WHERE partner_id = ${partner}`).toMatchObject([{ customer_id: dept, status: 'active' }]);
    await expect(orgs.acceptInvitation(sql, config, kim, i.token, { customerId: dept })).rejects.toThrow(/no longer valid/);
  });

  it('a person with no organisation creates one while accepting; several partners can serve it', async () => {
    const [a, b, lee] = [await person(sql, 'a@msp.example'), await person(sql, 'b@msp.example'), await person(sql, 'lee@new.example')];
    const [pa, pb] = [await approvedPartner(sql, 'MSP A', a), await approvedPartner(sql, 'MSP B', b)];
    const made = await orgs.acceptInvitation(sql, config, lee, (await invite(a, pa, lee.label, 'New Clinic')).token, { create: { name: 'New Clinic', country: 'AU' } });
    const again = await orgs.acceptInvitation(sql, config, lee, (await invite(b, pb, lee.label, 'New Clinic')).token, { customerId: made.customerId });
    expect(again.customerId).toBe(made.customerId);
    expect(await sql`SELECT 1 FROM customers WHERE billing_email = ${lee.label}`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM partner_relationships WHERE customer_id = ${made.customerId} AND status = 'active'`).toHaveLength(2);
  });

  it('expires, can be declined or cancelled, and a new one replaces the old', async () => {
    const [biz, sam] = [await person(sql, 'owner3@bizit.example'), await person(sql, 'sam@late.example')];
    const partner = await approvedPartner(sql, 'Late IT', biz);
    const org = await organisation(sql, 'Late', sam);
    const one = await invite(biz, partner, sam.label), two = await invite(biz, partner, sam.label);
    await expect(orgs.acceptInvitation(sql, config, sam, one.token, { customerId: org })).rejects.toThrow(/no longer valid/);
    await sql`UPDATE partner_invitations SET expires_at = now() - interval '1 second' WHERE id = ${two.invitationId}`;
    await expect(orgs.acceptInvitation(sql, config, sam, two.token, { customerId: org })).rejects.toThrow(/no longer valid/);
    const three = await invite(biz, partner, sam.label);
    await orgs.declineInvitation(sql, config, sam, three.token);
    await expect(orgs.acceptInvitation(sql, config, sam, three.token, { customerId: org })).rejects.toThrow(/no longer valid/);
    const four = await invite(biz, partner, sam.label);
    await expect(orgs.cancelInvitation(sql, sam, partner, four.invitationId)).rejects.toThrow(/not found/i);
    await orgs.cancelInvitation(sql, biz, partner, four.invitationId);
    await expect(orgs.acceptInvitation(sql, config, sam, four.token, { customerId: org })).rejects.toThrow(/no longer valid/);
    await sql`UPDATE partners SET status = 'suspended' WHERE customer_id = ${partner}`;
    await expect(invite(biz, partner, sam.label)).rejects.toThrow(/not active/);
  });

  it('two people accepting at the same moment link it once', async () => {
    const [biz, pat] = [await person(sql, 'owner4@bizit.example'), await person(sql, 'pat@race.example')];
    const partner = await approvedPartner(sql, 'Race IT', biz);
    const { token } = await invite(biz, partner, pat.label);
    const r = await Promise.allSettled([1, 2, 3, 4].map(() => orgs.acceptInvitation(sql, config, pat, token, { create: { name: 'Race Pty Ltd', country: 'AU' } })));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await sql`SELECT 1 FROM customers WHERE billing_email = ${pat.label}`).toHaveLength(1);
  });

  it('a member without management rights, or an unverified address, cannot accept', async () => {
    const [biz, boss, clerk] = [await person(sql, 'owner5@bizit.example'), await person(sql, 'boss@role.example'), await person(sql, 'clerk@role.example')];
    const partner = await approvedPartner(sql, 'Role IT', biz);
    const org = await organisation(sql, 'Role', boss);
    await sql`INSERT INTO customer_members (customer_id, portal_user_id, role) VALUES (${org}, ${clerk.id}, 'billing')`;
    const { token } = await invite(biz, partner, clerk.label);
    await expect(orgs.acceptInvitation(sql, config, clerk, token, { customerId: org })).rejects.toThrow(/not found/i);
    await sql`UPDATE portal_users SET email_verified_at = NULL WHERE id = ${clerk.id}`;
    await expect(orgs.acceptInvitation(sql, config, clerk, token, { create: { name: 'X', country: 'AU' } })).rejects.toThrow(/sign in/i);
  });
});

it('is refused while the partner programme is switched off', async () => {
  const off = testConfig().config;
  const biz = await person(sql, 'owner6@bizit.example');
  const partner = await approvedPartner(sql, 'Off IT', biz);
  await expect(orgs.inviteCustomer(sql, off, biz, partner, { email: 'a@b.example', organisationName: 'B' })).rejects.toThrow(/not available/);
});
