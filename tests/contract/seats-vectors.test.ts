// repass-seats-v1 vectors shared with client teams (scripts/generate-seats-vectors.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { signedBytes, verifyEnvelope, type Envelope } from '../../src/crypto/envelope.ts';
import { getProtocol } from '../../src/domain/protocols.ts';
import { buildLicenseClaimsSeatsV1, validateLicenseClaimsSeatsV1 } from '../../src/domain/seats-claims.ts';
import { base64Decode, base64UrlDecode, decodeUtf8, encodeUtf8 } from '../../src/lib/encoding.ts';

const V = JSON.parse(readFileSync(new URL('../fixtures/seats-test-vectors.json', import.meta.url), 'utf8')) as {
  validateAs: { productId: string; majorVersion: number; now: string }; key: { keyId: string; spki: string };
  vectors: Array<{ name: string; expect: 'valid' | 'invalid'; claims?: Record<string, unknown>; envelope: Envelope }>;
};
// The raw point is the last 65 bytes of the SPKI.
const trusted = [{ keyId: V.key.keyId, algorithm: 'ECDSA-P256-SHA256' as const, publicKey: new Uint8Array(base64Decode(V.key.spki).slice(-65)) }];
const protocol = getProtocol('repass-seats-v1')!;

describe('repass-seats-v1 vectors', () => {
  for (const v of V.vectors) {
    it(`${v.name} is ${v.expect}`, async () => {
      const r = await verifyEnvelope(JSON.stringify(v.envelope), 'repass-seats-v1', trusted, protocol.signatureAlgorithms);
      const now = Date.parse(V.validateAs.now);
      const accepted = r.ok && validateLicenseClaimsSeatsV1(r.claims).length === 0 && r.claims.productId === V.validateAs.productId
        && r.claims.majorVersion === V.validateAs.majorVersion && !(typeof r.claims.expiresAt === 'string' && Date.parse(r.claims.expiresAt) <= now);
      expect(accepted).toBe(v.expect === 'valid');
    });
  }

  it('builds exactly the vector payload bytes', () => {
    for (const v of V.vectors.filter((x) => x.claims)) {
      const c = v.claims as Record<string, string & number>;
      const built = buildLicenseClaimsSeatsV1({
        licenseId: c.licenseId!, customerId: c.customerId!, productId: c.productId!, majorVersion: c.majorVersion!, edition: c.edition!, organisation: c.organisation!,
        issuedAt: new Date(c.issuedAt!), expiresAt: c.expiresAt ? new Date(c.expiresAt) : null, maxConcurrentUsers: c.maxConcurrentUsers ?? 'unlimited',
      });
      expect(JSON.stringify(built), v.name).toBe(decodeUtf8(base64UrlDecode(v.envelope.payload)));
    }
  });

  it('signs the format name, a newline and the payload, with 64-byte signatures', () => {
    const payload = encodeUtf8('{}');
    expect(decodeUtf8(signedBytes(protocol.licenseFormat, payload))).toBe('repass-seats-v1\n{}');
    for (const v of V.vectors.filter((x) => x.expect === 'valid')) for (const s of v.envelope.signatures) expect(base64UrlDecode(s.signature).length).toBe(64);
  });

  it('refuses to build licences a client would reject or misread', () => {
    const ok: Parameters<typeof buildLicenseClaimsSeatsV1>[0] = { licenseId: 'lic_1', customerId: 'cus_1', productId: 'custodia', majorVersion: 1, edition: 'business', organisation: 'Example', issuedAt: new Date('2026-12-01T00:00:00Z'), expiresAt: null, maxConcurrentUsers: 25 };
    const build = (o: Partial<typeof ok>) => () => buildLicenseClaimsSeatsV1({ ...ok, ...o });
    expect(build({})).not.toThrow();
    for (const users of [0, -5, 1.5, 2 ** 31, null]) expect(build({ maxConcurrentUsers: users }), String(users)).toThrow();
    expect(build({ maxConcurrentUsers: 'unlimited' })).toThrow(/only enterprise/);
    expect(build({ edition: 'enterprise' })).toThrow(/must not have maxConcurrentUsers/);
    expect(build({ edition: 'enterprise', maxConcurrentUsers: null })).toThrow(/explicit unlimited/);
    expect(build({ edition: 'trial' })).toThrow(/must expire/);
    expect(build({ edition: 'community' })).toThrow(/edition/);
    expect(build({ organisation: '  ' })).toThrow(/organisation is required/);
    expect(build({ organisation: 'someone@example.test' })).toThrow(/email/);
    expect(build({ expiresAt: new Date('2026-11-01T00:00:00Z') })).toThrow(/later than issuedAt/);
  });
});
