# Licensing handoff for Custodia

For whoever works on [Custodia](https://github.com/repasscloud/custodia), including its Claude sessions. It covers Custodia's issues #14 and #36. Checked on 26 December 2026 against Custodia `dev` at `b8471f8`: a licence for every edition was bought from the licence server, installed in Custodia's real API, and its user limit enforced.

**In short:** the licence server now issues `repass-seats-v1` exactly as `docs/licensing-contract.md` proposed. Custodia's verifier needs no changes. What remains is one public key, shared test files and some wording.

## What to do in Custodia

1. **Test files:** copy [`seats-test-vectors.json`](https://github.com/repasscloud/license-server-app/blob/dev/tests/fixtures/seats-test-vectors.json) into `tests/Custodia.UnitTests` and check every entry with the real `LicenceVerifier` (details below).
2. **Wording:** the format is no longer a proposal. Update `docs/licensing-contract.md`, the comment above `LicenceVerifier` and any status page that says "proposed" or "not issued yet".
3. **Production key: pending.** The owner creates it on the production licence server and sends one line for `TrustedKeys.All` in `src/Custodia.Infrastructure/Licensing/Licence.cs`. Until then, keep the list empty in normal builds. Never add `vector-p256`: anyone can sign with it.
4. **Release:** ship 1.0.0 with that key before any licence is sold.

Don't add a call to the licence server, a device or installation check, or an email address to the licence.

## The licence file

`licence.json`, UTF-8 JSON, at most 64 KiB:

```json
{ "format": "repass-seats-v1", "payload": "<base64url>", "signatures": [{ "signatureAlgorithm": "ECDSA-P256-SHA256", "keyId": "…", "signature": "<base64url>" }] }
```

- Signed bytes: `UTF8("repass-seats-v1")`, then byte `0x0A`, then the decoded payload bytes.
- The signature is 64 bytes, IEEE P1363. Base64url has no padding.
- There are 1 to 8 signatures. Skip unknown keys and algorithms; accept the file if any trusted signature is valid. That is how keys are replaced.
- Reject unknown fields, in the file and in the claims.

### Claims

| Claim | Rule |
| --- | --- |
| `schemaVersion` | `1` |
| `licenseId`, `customerId` | Opaque text, up to 128 characters. An upgrade has a new `licenseId`; a correction keeps it. |
| `productId`, `majorVersion` | `custodia`, `1` |
| `edition` | `small-business`, `business`, `professional`, `enterprise` or `trial` |
| `organisation` | Required, not blank. The name the buyer typed. |
| `issuedAt` | RFC 3339, UTC |
| `perpetual` | If true, `expiresAt` must be absent. If false, it is required. |
| `expiresAt` | RFC 3339, UTC |
| `maxConcurrentUsers` | A whole number, 1 or more. Must be absent for `enterprise`, where it means no limit. Missing anywhere else is an error, never "unlimited". |

### Editions on sale

| Edition | People at once | Ends |
| --- | --- | --- |
| Trial | 5 | 14 days after ordering |
| Small Business | 5 | Never |
| Business | 25 | Never |
| Professional | 100 | Never |
| Enterprise | No limit | Never |

Always use the number in the file, not this table: support can raise a customer's limit. Standalone is not sold yet.

## Test files

The JSON holds `key` (public half), `validateAs` (`custodia`, version 1, at `2026-12-10T00:00:00Z`) and `vectors`, each with a `name`, an `expect` of `valid` or `invalid`, and an `envelope`. Serialise the envelope, pass it to `new LicenceVerifier([new(key.keyId, key.spki)])` with that time, and expect claims or a `LicenceException`.

- **Valid:** `small-business-5`, `business-25`, `professional-100`, `enterprise-unlimited`, `trial-5`, `unknown-extra-signature-is-skipped`
- **Bad signature:** `altered-limit`, `unknown-key`, `wrong-key-same-id`, `ed25519-only`, `signed-as-repass-license-v1`
- **Wrong licence:** `wrong-product`, `wrong-major`, `expired-trial`
- **Bad terms:** `limit-zero`, `limit-negative`, `limit-missing`, `enterprise-with-limit`, `no-expiry-but-not-perpetual`, `perpetual-with-expiry`, `unknown-field`, `organisation-blank`

To try a file by hand, use the [test kit](https://github.com/repasscloud/license-server-app/tree/dev/docs/custodia-test-kit) with a local test build.

## What the customer does

1. Orders at `https://license-server.repasscloud.com/store/products/custodia` and gives their organisation's name. A trial needs no card.
2. Gets an email with install steps, signs in at `/portal` and downloads `licence.json`.
3. Puts it where Custodia reads it (`/config/licence.json` with Docker, or `Licence__FilePath`). No restart.

| Event | What reaches Custodia |
| --- | --- |
| Upgrade, higher limit or corrected name | A new file. The customer replaces the old one. |
| Trial ends | Nothing. The file expires by its own date; the customer was emailed a week earlier. |
| Refund | Nothing. The customer is asked to remove the file; it cannot be switched off remotely. |
| Lost file | The customer downloads it again from the portal. |

## Acceptance tests

- [ ] Every test file gives its expected result.
- [ ] A normal build with no production key accepts no licence.
- [ ] With 5 allowed, the sixth person is refused until someone signs out or their session ends.
- [ ] Enterprise admits more than 100 people.
- [ ] Replacing the file raises the limit without a restart.
- [ ] A trial that ends while the server runs stops asset work. Administrators can still sign in, and no data is lost.
- [ ] No licence check makes a network request.
- [ ] After the production key is added: a trial from the live store installs and shows the right organisation and limit.

The licence server repeats the main checks with `scripts/custodia-rehearsal.sh`.
