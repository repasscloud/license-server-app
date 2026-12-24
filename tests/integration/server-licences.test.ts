// Offline server licences (repass-seats-v1) through the real issuance path, plus Custodia's own
// verifier when CUSTODIA_VERIFIER_DLL points at the build of tests/custodia:
//   git clone https://github.com/repasscloud/custodia
//   dotnet build tests/custodia -p:CustodiaDir=$PWD/custodia --artifacts-path /tmp/custodia-verifier
//   export CUSTODIA_VERIFIER_DLL=/tmp/custodia-verifier/bin/CustodiaVerifier/debug/CustodiaVerifier.dll

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.ts';
import type { Envelope } from '../../src/crypto/envelope.ts';
import type { Sql } from '../../src/db/client.ts';
import { validateLicenseClaimsSeatsV1 } from '../../src/domain/seats-claims.ts';
import { base64UrlDecode, decodeUtf8 } from '../../src/lib/encoding.ts';
import * as catalogue from '../../src/services/catalogue.ts';
import { grantEntitlements } from '../../src/services/entitlements.ts';
import { amendEntitlement, licenseFileForDownload, revealActivationKey, rotateActivationKey } from '../../src/services/licensing.ts';
import { MachineError, renew } from '../../src/services/machine.ts';
import { exportTrustedKeys, setKeyEligibility, setKeyTrust } from '../../src/services/signing-keys.ts';
import { freshDatabase } from '../helpers/db.ts';
import { deviceActor, makeCustomer, makeOffer, seedProduct, seedServerProduct, superActor, testConfig, type SeededProduct } from '../helpers/fixtures.ts';

const DLL = process.env.CUSTODIA_VERIFIER_DLL ?? '';
const available = DLL !== '' && existsSync(DLL);
const VECTORS = JSON.parse(readFileSync(new URL('../fixtures/seats-test-vectors.json', import.meta.url), 'utf8')) as {
  validateAs: { now: string }; key: { keyId: string; spki: string }; vectors: Array<{ name: string; expect: string; envelope: Envelope }>;
};

let sql: Sql;
let config: Config;
let drop: () => Promise<void>;
let seeded: SeededProduct;
const admin = superActor();
const claimsOf = (e: Envelope) => JSON.parse(decodeUtf8(base64UrlDecode(e.payload))) as Record<string, unknown>;

/** Judge files with Custodia's own code. */
function custodia(files: unknown[], keys: Array<{ keyId: string; publicKey: string }>, now: string) {
  const r = spawnSync('dotnet', [DLL], { encoding: 'utf8', input: JSON.stringify({ keys, now, files: files.map((f) => JSON.stringify(f)) }) });
  if (r.status !== 0) throw new Error(r.stderr || String(r.error));
  return JSON.parse(r.stdout) as Array<{ claims: { maxConcurrentUsers: number | null; edition: string; organisation: string } | null; problem: string | null }>;
}

async function grant(sku: string, quantity = 1) {
  const c = await makeCustomer(sql, admin);
  const g = await grantEntitlements(sql, config, admin, { customerId: c.id, offerSku: sku, quantity, reason: 'test grant' });
  const file = await licenseFileForDownload(sql, config, admin, g.entitlements[0]!.licenseId);
  return { customerId: c.id, created: g.entitlements, ...g.entitlements[0]!, envelope: file.envelope, claims: claimsOf(file.envelope) };
}

beforeAll(async () => {
  ({ sql, drop } = await freshDatabase());
  ({ config } = testConfig());
  seeded = await seedServerProduct(sql, config, admin);
  const e = seeded.editions;
  await makeOffer(sql, admin, 'cu1-small', [{ editionPolicyId: e['small-business'], termType: 'perpetual', concurrentUsersPerUnit: 5, quantityScalesSeats: true }], { maxQuantity: 20 });
  await makeOffer(sql, admin, 'cu1-business', [{ editionPolicyId: e.business, termType: 'perpetual', concurrentUsersPerUnit: 25 }]);
  await makeOffer(sql, admin, 'cu1-enterprise', [{ editionPolicyId: e.enterprise, termType: 'perpetual', unlimitedUsers: true }]);
  await makeOffer(sql, admin, 'cu1-trial', [{ editionPolicyId: e.trial, termType: 'fixed_term', termInterval: 'day', termIntervalCount: 14, concurrentUsersPerUnit: 5 }], { billing: 'free' });
});
afterAll(async () => drop?.());

describe('issuing server licences', () => {
  it('5 users x quantity 2 is one 10-user licence with no activation key', async () => {
    const g = await grant('cu1-small', 2);
    expect(g.created).toHaveLength(1);
    expect(g.activationKey).toBeNull();
    expect(await sql`SELECT 1 FROM activation_keys WHERE license_id = ${g.licenseId}`).toHaveLength(0);
    expect(g.envelope.format).toBe('repass-seats-v1');
    expect(g.envelope.signatures.map((s) => s.signatureAlgorithm)).toEqual(['ECDSA-P256-SHA256']);
    expect(validateLicenseClaimsSeatsV1(g.claims)).toEqual([]);
    expect(g.claims).toMatchObject({ maxConcurrentUsers: 10, edition: 'small-business', perpetual: true, organisation: 'Example Pty Ltd', licenseId: g.licenseId, customerId: g.customerId });
    expect(g.claims).not.toHaveProperty('expiresAt');
  });

  it('enterprise is unlimited and has no number; a trial has five users and ends after 14 days', async () => {
    expect((await grant('cu1-enterprise')).claims).not.toHaveProperty('maxConcurrentUsers');
    const { claims } = await grant('cu1-trial');
    expect(claims).toMatchObject({ edition: 'trial', perpetual: false, maxConcurrentUsers: 5 });
    expect(Date.parse(claims.expiresAt as string) - Date.parse(claims.issuedAt as string)).toBe(14 * 86_400_000);
  });

  it('every device operation is refused', async () => {
    const g = await grant('cu1-business');
    // The licence ID alone must not hand out a licence, and the reply must not confirm it exists.
    await expect(renew(sql, config, deviceActor, g.licenseId, { productId: 'custodia', majorVersion: 1 })).rejects.toSatisfy((e: unknown) => e instanceof MachineError && e.code === 'not_found');
    await expect(rotateActivationKey(sql, config, admin, g.licenseId)).rejects.toThrow(/no activation key/);
    expect(await revealActivationKey(sql, config, admin, g.licenseId)).toBeNull();
    await expect(amendEntitlement(sql, config, admin, g.licenseId, { seats: 5, reason: 'wrong limit' })).rejects.toThrow(/device-seat/);
  });

  it('snapshots written before server licences existed can still be amended', async () => {
    const cd = await seedProduct(sql, config, admin);
    await makeOffer(sql, admin, 'cd2-biz', [{ editionPolicyId: cd.editions.business, termType: 'perpetual', seatsPerUnit: 1 }]);
    const c = await makeCustomer(sql, admin);
    const { licenseId, entitlementId } = (await grantEntitlements(sql, config, admin, { customerId: c.id, offerSku: 'cd2-biz', reason: 'old licence' })).entitlements[0]!;
    await sql`WITH old AS (INSERT INTO entitlement_policy_snapshots (id, snapshot, reason, created_by)
      SELECT 'eps_old', s.snapshot - 'concurrentUsers', 'old shape', 'test' FROM entitlement_policy_snapshots s JOIN entitlements e ON e.policy_snapshot_id = s.id WHERE e.id = ${entitlementId} RETURNING id)
      UPDATE entitlements SET policy_snapshot_id = (SELECT id FROM old) WHERE id = ${entitlementId}`;
    await amendEntitlement(sql, config, admin, licenseId, { seats: 4, reason: 'more seats' });
    expect(claimsOf((await licenseFileForDownload(sql, config, admin, licenseId)).envelope)).toMatchObject({ maxActivations: 4 });
  });
});

describe('refusing unsafe configuration', () => {
  const offer = (component: Record<string, unknown>, extra = {}) => makeOffer(sql, admin, `bad-${Math.random().toString(36).slice(2)}`, [{ termType: 'perpetual', ...component }], extra);

  it('refuses limits, terms and quantities that do not fit the edition', async () => {
    const e = seeded.editions;
    await expect(offer({ editionPolicyId: e.business })).rejects.toThrow(/Set the number of concurrent users/);
    await expect(offer({ editionPolicyId: e.business, concurrentUsersPerUnit: 0 })).rejects.toThrow();
    await expect(offer({ editionPolicyId: e.business, unlimitedUsers: true })).rejects.toThrow(/Only enterprise/);
    await expect(offer({ editionPolicyId: e.enterprise, concurrentUsersPerUnit: 500 })).rejects.toThrow(/must be set to unlimited/);
    await expect(offer({ editionPolicyId: e.enterprise, unlimitedUsers: true, concurrentUsersPerUnit: 5 })).rejects.toThrow(/only one of/);
    await expect(offer({ editionPolicyId: e.enterprise, unlimitedUsers: true, quantityScalesSeats: true })).rejects.toThrow(/quantityScalesSeats needs/);
    await expect(offer({ editionPolicyId: e.business, seatsPerUnit: 5 })).rejects.toThrow(/Set the number of concurrent users/);
    await expect(offer({ editionPolicyId: e.trial, concurrentUsersPerUnit: 5 })).rejects.toThrow(/fixed term/);
    await expect(offer({ editionPolicyId: e.business, concurrentUsersPerUnit: 25, termType: 'subscription' }, { billing: 'recurring' })).rejects.toThrow(/never call home/);
    await expect(offer({ editionPolicyId: e.business, concurrentUsersPerUnit: 25 }, { maxQuantity: 2 })).rejects.toThrow(/Quantities above 1/);
    const cd = await seedProduct(sql, config, admin, 'devices', 3);
    await expect(offer({ editionPolicyId: cd.editions.enterprise, concurrentUsersPerUnit: 5 })).rejects.toThrow(/only apply to concurrent-user/);
    await expect(catalogue.upsertEditionPolicy(sql, admin, { productMajorId: seeded.majorId, editionId: 'business', displayName: 'Business', activationModel: 'device_seats', ownership: 'organisation' })).rejects.toThrow(/concurrent users/);
    await expect(catalogue.upsertEditionPolicy(sql, admin, { productMajorId: seeded.majorId, editionId: 'business', displayName: 'Business', activationModel: 'concurrent_users', ownership: 'individual' })).rejects.toThrow(/organisation/);
  });

  it('only P-256 keys can sign, even when the protocol is chosen after the key', async () => {
    await setKeyTrust(sql, admin, { keyId: 'vector-ed25519', productMajorId: seeded.majorId, trustedSinceVersion: '1.0.0' });
    await expect(setKeyEligibility(sql, admin, { keyId: 'vector-ed25519', productMajorId: seeded.majorId, eligible: true })).rejects.toThrow(/only verify ECDSA-P256-SHA256/);
    const p = await catalogue.createProduct(sql, admin, { slug: 'late', name: 'Late' });
    const m = await catalogue.createMajor(sql, admin, { productId: p.id, majorVersion: 1, protocolId: 'repass-v1' });
    await catalogue.upsertRelease(sql, admin, { productMajorId: m.id, version: '1.0.0', status: 'shipped', isMinimumSupported: true });
    await setKeyTrust(sql, admin, { keyId: 'vector-ed25519', productMajorId: m.id, trustedSinceVersion: '1.0.0' });
    await setKeyEligibility(sql, admin, { keyId: 'vector-ed25519', productMajorId: m.id, eligible: true });
    await expect(catalogue.updateMajor(sql, admin, m.id, { protocolId: 'repass-seats-v1' })).rejects.toThrow(/cannot verify vector-ed25519/);
  });
});

describe.skipIf(!available)("Custodia's own verifier", () => {
  it('agrees with every shared vector', () => {
    const results = custodia(VECTORS.vectors.map((v) => v.envelope), [{ keyId: VECTORS.key.keyId, publicKey: VECTORS.key.spki }], VECTORS.validateAs.now);
    expect(results.map((r, i) => [VECTORS.vectors[i]!.name, r.problem === null ? 'valid' : 'invalid'])).toEqual(VECTORS.vectors.map((v) => [v.name, v.expect]));
  });

  it('accepts the sample licences and the key line in docs/custodia-test-kit', () => {
    const kit = (f: string) => readFileSync(new URL(`../../docs/custodia-test-kit/${f}`, import.meta.url), 'utf8');
    const [, keyId, publicKey] = /new\("([^"]+)", "([^"]+)"\)/.exec(kit('TrustedKeys.test-build.cs.txt'))!;
    const results = custodia(['small-business', 'business', 'professional', 'enterprise', 'trial'].map((e) => JSON.parse(kit(`licence-${e}.json`))), [{ keyId: keyId!, publicKey: publicKey! }], '2026-12-24T00:00:00Z');
    expect(results.map((r) => r.problem ?? r.claims!.maxConcurrentUsers)).toEqual([5, 25, 100, null, 5]);
  });

  it('accepts licences this server issues, using the exported public key', async () => {
    const key = (await exportTrustedKeys(sql, seeded.majorId)).find((k) => k.algorithm === 'ECDSA-P256-SHA256')!;
    const files = [await grant('cu1-small', 2), await grant('cu1-business'), await grant('cu1-enterprise'), await grant('cu1-trial')].map((g) => g.envelope);
    const keys = [{ keyId: key.keyId, publicKey: key.spki! }];
    const results = custodia(files, keys, new Date().toISOString());
    expect(results.map((r) => r.problem)).toEqual([null, null, null, null]);
    expect(results.map((r) => r.claims!.maxConcurrentUsers)).toEqual([10, 25, null, 5]);
    // The same trial stops working after 14 days, offline.
    expect(custodia([files[3]], keys, new Date(Date.now() + 15 * 86_400_000).toISOString())[0]!.problem).toMatch(/expired/);
  });
});

describe.skipIf(available)("Custodia's own verifier", () => {
  it('BLOCKED: CUSTODIA_VERIFIER_DLL not set or missing — real-client check not run', () => expect(available).toBe(false));
});
