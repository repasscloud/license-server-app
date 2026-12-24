// Writes tests/fixtures/seats-test-vectors.json: signed repass-seats-v1 files, good and bad, shared
// with client teams. Uses the PUBLIC vector seeds only. ECDSA signatures are randomised, so
// running this again changes the bytes; do it only when the format gains a case.
import { readFileSync, writeFileSync } from 'node:fs';
import { derivePublicKey, importPrivateKey, p256Spki, type SignatureAlgorithm } from '../src/crypto/algorithms.ts';
import { buildEnvelope, type Envelope, type Signer } from '../src/crypto/envelope.ts';
import { buildLicenseClaimsSeatsV1, SEATS_LICENSE_FORMAT } from '../src/domain/seats-claims.ts';
import { base64UrlDecode, base64UrlEncode, decodeUtf8, encodeUtf8, hexDecode } from '../src/lib/encoding.ts';

const fixtures = new URL('../tests/fixtures/', import.meta.url);
const { keys } = JSON.parse(readFileSync(new URL('v1-test-vectors.json', fixtures), 'utf8')) as { keys: Array<{ keyId: string; algorithm: SignatureAlgorithm; testOnlyPrivateSeedHex: string }> };
const signer = async (algorithm: SignatureAlgorithm, seed?: string, keyId?: string): Promise<Signer> => {
  const k = keys.find((x) => x.algorithm === algorithm)!;
  return { keyId: keyId ?? k.keyId, algorithm, key: await importPrivateKey(algorithm, hexDecode(seed ?? k.testOnlyPrivateSeedHex)) };
};
const p256 = await signer('ECDSA-P256-SHA256');
const p256Key = keys.find((k) => k.algorithm === 'ECDSA-P256-SHA256')!;

const issuedAt = new Date('2026-12-01T00:00:00Z');
const base = { customerId: 'cus_vector_001', productId: 'custodia', majorVersion: 1, organisation: 'Example Organisation Pty Ltd', issuedAt, expiresAt: null };
const claims = (edition: string, maxConcurrentUsers: number | 'unlimited', expiresAt: Date | null = null) =>
  buildLicenseClaimsSeatsV1({ ...base, licenseId: `lic_vector_${edition.replace('-', '_')}`, edition, maxConcurrentUsers, expiresAt });
const sign = async (c: Record<string, unknown>, signers = [p256], format: string = SEATS_LICENSE_FORMAT) => (await buildEnvelope(format, c, signers, 8)).envelope;
const small = claims('small-business', 5);
const altered = (e: Envelope): Envelope => ({ ...e, payload: base64UrlEncode(encodeUtf8(decodeUtf8(base64UrlDecode(e.payload)).replace('"maxConcurrentUsers":5', '"maxConcurrentUsers":500'))) });

const vectors: Array<{ name: string; expect: 'valid' | 'invalid'; envelope: Envelope; claims?: Record<string, unknown> }> = [];
const valid = async (name: string, c: Record<string, unknown>, signers = [p256]) => vectors.push({ name, expect: 'valid', claims: c, envelope: await sign(c, signers) });
const invalid = (name: string, envelope: Envelope) => vectors.push({ name, expect: 'invalid', envelope });

await valid('small-business-5', small);
await valid('business-25', claims('business', 25));
await valid('professional-100', claims('professional', 100));
await valid('enterprise-unlimited', claims('enterprise', 'unlimited'));
await valid('trial-5', claims('trial', 5, new Date('2026-12-15T00:00:00Z')));
await valid('unknown-extra-signature-is-skipped', small, [await signer('ECDSA-P256-SHA256', '05'.repeat(32), 'vector-next-key'), p256]);
invalid('altered-limit', altered(await sign(small)));
invalid('unknown-key', await sign(small, [await signer('ECDSA-P256-SHA256', '05'.repeat(32), 'vector-next-key')]));
invalid('wrong-key-same-id', await sign(small, [await signer('ECDSA-P256-SHA256', '05'.repeat(32))]));
invalid('ed25519-only', await sign(small, [await signer('Ed25519')]));
invalid('signed-as-repass-license-v1', { ...(await sign(small, [p256], 'repass-license-v1')), format: SEATS_LICENSE_FORMAT });
invalid('wrong-product', await sign({ ...small, productId: 'cursedelete' }));
invalid('wrong-major', await sign({ ...small, majorVersion: 2 }));
invalid('limit-zero', await sign({ ...small, maxConcurrentUsers: 0 }));
invalid('limit-negative', await sign({ ...small, maxConcurrentUsers: -1 }));
invalid('limit-missing', await sign(Object.fromEntries(Object.entries(small).filter(([k]) => k !== 'maxConcurrentUsers'))));
invalid('enterprise-with-limit', await sign({ ...claims('enterprise', 'unlimited'), maxConcurrentUsers: 100 }));
invalid('expired-trial', await sign(claims('trial', 5, new Date('2026-12-02T00:00:00Z'))));
invalid('no-expiry-but-not-perpetual', await sign({ ...small, perpetual: false }));
invalid('perpetual-with-expiry', await sign({ ...small, expiresAt: '2027-12-01T00:00:00Z' }));
invalid('unknown-field', await sign({ ...small, surprise: true }));
invalid('organisation-blank', await sign({ ...small, organisation: ' ' }));

writeFileSync(new URL('seats-test-vectors.json', fixtures), JSON.stringify({
  description: 'repass-seats-v1 vectors. The key is PUBLIC test material: never trust it in a shipped build.',
  validateAs: { productId: 'custodia', majorVersion: 1, now: '2026-12-10T00:00:00Z' },
  key: { keyId: p256Key.keyId, algorithm: p256Key.algorithm, spki: p256Spki(await derivePublicKey('ECDSA-P256-SHA256', hexDecode(p256Key.testOnlyPrivateSeedHex))) },
  vectors,
}, null, 2) + '\n');
console.log(`${vectors.length} vectors written`);
