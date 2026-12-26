# Custodia's production signing key

This key signs every Custodia licence. Custodia accepts a licence only if it was built with the matching public key, so create the key **once, on the production server**, before you release Custodia 1.0.0. Allow about half an hour.

| Half | Where it lives | Who may see it |
| --- | --- | --- |
| Private | Production PostgreSQL, encrypted. Created there and never shown or exported. | Nobody |
| Public | Custodia's source code | Anyone |

Don't create it on your Mac, in staging or with `openssl`, and never use the test key (`vector-p256`): its private half is public.

## 1. Before you start

- [ ] The production server is deployed: `curl -s https://license-server.repasscloud.com/readyz` shows `"configurationComplete":true`.
- [ ] `SIGNING_KEK_V1`, the secret that encrypts private keys, is set in production **and stored offline**, apart from database backups. [How to store it](signing-keys.md#kek-escrow-do-this-once-per-kek-version). If you lose every copy, this key can never sign again, and you would need a new key and a new Custodia release.
- [ ] You can sign in to `/admin` with the **Manage signing keys** permission and your authenticator app.

## 2. Create it

In the production admin: **Signing keys**, then generate a key with

- algorithm `ECDSA-P256-SHA256` (the only one Custodia accepts)
- key ID `custodia-p256-2026`, using the year you create it. It is written into every licence and cannot be changed.

Then **publish** it. Publishing lets you export the public half; it does not start signing.

<details><summary>The same with the API</summary>

Set up `rp` from [terminal-admin-api.md](terminal-admin-api.md) with a token that has `signing_keys:manage` and `signing_keys:read_public`.

```zsh
KEY=custodia-p256-2026
rp POST /signing-keys '{"algorithm":"ECDSA-P256-SHA256","keyId":"'$KEY'"}' | jq '{keyId, status}'
rp POST /signing-keys/$KEY/publish '{}' | jq .status
```
</details>

## 3. Back up

- [ ] Take a database backup now: it holds the only copy of the encrypted private key ([backup guide](backup-and-provider-migration.md)).
- [ ] Check again that `SIGNING_KEK_V1` is stored offline. You need both to recover, and they must not be kept together.

## 4. Give Custodia the public half

This uses `rp` from [terminal-admin-api.md](terminal-admin-api.md), with a token that has `signing_keys:read_public`:

```zsh
KEY=custodia-p256-2026
rp GET /signing-keys/trusted-export | jq -r --arg k "$KEY" '.data[] | select(.keyId == $k) | "new(\"\(.keyId)\", \"\(.spki)\"),"'
```

This prints one line. Add it to `TrustedKeys.All` in Custodia's `src/Custodia.Infrastructure/Licensing/Licence.cs`, above `#if CUSTODIA_DEMO`. It is public, so it is safe to commit. Release Custodia 1.0.0 with it.

## 5. Let it sign, and check one licence

After that release has shipped, do steps 3 to 6 of [the Custodia launch guide](custodia-launch.md). They record that Custodia 1.0.0 trusts the key, allow it to sign, and test a free trial on a real server before anything is sold.

If Custodia says "The licence was not signed by RePass Cloud", its build lacks the line from step 4, or has a different key ID.

## Later

- **Replacing the key:** [annual rotation](signing-keys.md#annual-key-rotation-per-algorithm). Add the new key beside the old one; removing the old one makes existing perpetual licences stop working.
- **If it may have leaked:** [what to do](signing-keys.md#incident-signing-key-suspected-compromised).
