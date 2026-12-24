// Writes docs/custodia-test-kit: a sample licence per Custodia edition and the C# line that makes
// a TEST build trust them. The key is the PUBLIC vector-p256 test key, so anyone can sign with
// it: never put it in a released Custodia. ECDSA signatures are random, so a rerun changes the files.
//
//   node scripts/custodia-test-kit.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { derivePublicKey, importPrivateKey, p256Spki } from '../src/crypto/algorithms.ts';
import { buildEnvelope } from '../src/crypto/envelope.ts';
import { buildLicenseClaimsSeatsV1, SEATS_LICENSE_FORMAT } from '../src/domain/seats-claims.ts';
import { hexDecode } from '../src/lib/encoding.ts';

const ALGORITHM = 'ECDSA-P256-SHA256';
const { keys } = JSON.parse(readFileSync(new URL('../tests/fixtures/v1-test-vectors.json', import.meta.url), 'utf8')) as { keys: Array<{ keyId: string; algorithm: string; testOnlyPrivateSeedHex: string }> };
const test = keys.find((k) => k.algorithm === ALGORITHM)!;
const seed = hexDecode(test.testOnlyPrivateSeedHex);
const signer = { keyId: test.keyId, algorithm: ALGORITHM, key: await importPrivateKey(ALGORITHM, seed) } as const;
const out = new URL('../docs/custodia-test-kit/', import.meta.url);
mkdirSync(out, { recursive: true });

const EDITIONS: Array<[string, number | 'unlimited', Date | null]> = [
  ['small-business', 5, null], ['business', 25, null], ['professional', 100, null], ['enterprise', 'unlimited', null],
  // A real trial lasts 14 days. The sample lasts longer so the kit stays usable.
  ['trial', 5, new Date('2030-01-01T00:00:00Z')],
];
for (const [edition, maxConcurrentUsers, expiresAt] of EDITIONS) {
  const claims = buildLicenseClaimsSeatsV1({
    licenseId: `lic_sample_${edition.replace('-', '_')}`, customerId: 'cus_sample', productId: 'custodia', majorVersion: 1, edition,
    organisation: 'Sample Organisation (test only)', issuedAt: new Date('2026-12-01T00:00:00Z'), expiresAt, maxConcurrentUsers,
  });
  writeFileSync(new URL(`licence-${edition}.json`, out), JSON.stringify((await buildEnvelope(SEATS_LICENSE_FORMAT, claims, [signer], 8)).envelope, null, 2) + '\n');
}
writeFileSync(new URL('TrustedKeys.test-build.cs.txt', out), `// TEST BUILDS ONLY. Anyone can sign with this key: never release a build that trusts it.
// Add this line to TrustedKeys.All in src/Custodia.Infrastructure/Licensing/Licence.cs.
new("${test.keyId}", "${p256Spki(await derivePublicKey(ALGORITHM, seed))}"),
`);
console.log(`${EDITIONS.length} sample licences written to docs/custodia-test-kit`);
