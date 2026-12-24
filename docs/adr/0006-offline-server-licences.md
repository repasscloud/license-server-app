# ADR-0006: Offline licences for self-hosted servers (`repass-seats-v1`)

- **Status:** Accepted
- **Date:** 2026-12-24
- **Affected clients:** Custodia major `1` (first client)

## Context

Custodia is one server that an organisation runs itself, licensed by how many people use it at once.
`repass-license-v1` cannot express that: clients reject unknown fields and `maxActivations` counts
devices. Custodia already verifies a separate format,
[`repass-seats-v1`](https://github.com/repasscloud/custodia/blob/dev/docs/licensing-contract.md).

## Decision

1. **Implement Custodia's format exactly**, as a second protocol in `src/domain/protocols.ts`.
   `repass-v1` claims, signed bytes and test vectors are unchanged.
2. **Bind the licence to an organisation name only.** A file can therefore be copied to a second
   installation. Nothing detects that; the name in the file identifies the buyer.
3. **Activation is an optional protocol capability.** This protocol has none: no activation key is
   created, and `/v1/*` answers `invalid_key` or `not_found`, exactly as for an unknown licence.
   A licence ID alone never returns a licence file.
4. **Unlimited must be explicit.** Only `enterprise` is unlimited and it carries no number. A missing
   or zero limit is an error in the catalogue, database, snapshot and claims.
5. **No subscriptions.** An installed file never calls home, so a subscription could not extend it.
   Use perpetual or fixed-term licences. Trials must have a fixed term.
6. **ECDSA P-256 only.** Custodia skips other algorithms, so a key of another kind cannot become
   eligible for a major that uses this protocol. The trusted-key export includes the public key as
   base64 SPKI (`spki`), which is what .NET and `TrustedKeys.cs` need.

## Consequences

- Refunding, revoking or downgrading cannot disable a file that is already installed. It stops new
  downloads. Only a fixed term ends by itself.
- The customer's server counts users. This server never learns who they are.
- To rotate the key, ship a Custodia release that trusts the new key, mark that release as the minimum
  supported, then make the key eligible. While both keys are eligible, new files carry both signatures.

## Verification

`tests/fixtures/seats-test-vectors.json` holds signed good and bad files for client teams.
`tests/integration/server-licences.test.ts` also compiles and runs Custodia's own `Licence.cs` when
`CUSTODIA_VERIFIER_DLL` is set. **CI does not run that part**; run it locally before changing this protocol.
