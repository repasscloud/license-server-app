# Putting Custodia on sale

Tested from an empty database by `scripts/custodia-rehearsal.sh`, which buys every edition and the trial, installs each licence in a real Custodia server and checks its user limit. Run it again after changing either product:

```zsh
scripts/custodia-rehearsal.sh ~/path/to/custodia dev      # or a git URL; needs .NET 10 and Docker
```

It uses test keys and test prices, works in a temporary copy and never contacts Stripe.

## Before you start

- This server is deployed ([go-live.md](go-live.md)).
- You have approved the [prices](../catalogue/README.md#prices). Ten of the 11 currencies were calculated from AUD.
- You have `rp` from [terminal-admin-api.md](terminal-admin-api.md), with a token that has `products:read`, `products:write`, `prices:read`, `prices:write`, `signing_keys:read_public` and `signing_keys:manage`.

Every step can also be done in the admin portal under **Signing keys**, **Import** and **Products**.

## 1. Create the signing key

[Custodia's production signing key](custodia-production-key.md) explains this step in full, including what to back up first.

```zsh
KEY=custodia-p256-2026
rp POST /signing-keys '{"algorithm":"ECDSA-P256-SHA256","keyId":"'$KEY'"}' | jq '{keyId, status}'
rp POST /signing-keys/$KEY/publish '{}' | jq .status
```

## 2. Make Custodia trust it

This prints the line for `TrustedKeys.All` in Custodia's `src/Custodia.Infrastructure/Licensing/Licence.cs`:

```zsh
rp GET /signing-keys/trusted-export | jq -r --arg k "$KEY" '.data[] | select(.keyId == $k) | "new(\"\(.keyId)\", \"\(.spki)\"),"'
```

Add it, release Custodia 1.0.0, and make sure that release has shipped before step 4. Never add the `vector-p256` line from the [test kit](../custodia-test-kit/README.md) to a release: anyone can sign with that key.

## 3. Import the catalogue as drafts

```zsh
npm run catalogue:import -- docs/catalogue/custodia.csv            # preview; changes nothing
npm run catalogue:import -- docs/catalogue/custodia.csv --apply
```

Expect five rows to create and no errors. Nothing is on sale yet.

## 4. Allow licences to be signed

```zsh
PRODUCT=$(rp GET '/products?limit=200' | jq -r '.data[] | select(.slug == "custodia") | .id')
MAJOR=$(rp GET /products/$PRODUCT | jq -r '.majors[] | select(.major_version == 1) | .id')
rp PATCH /products/$PRODUCT '{"status":"active","description":"Self-hosted asset management for organisations that keep their data on their own server."}' >/dev/null
rp PATCH /majors/$MAJOR '{"status":"active"}' >/dev/null
rp POST /majors/$MAJOR/releases '{"version":"1.0.0","status":"shipped","isMinimumSupported":true}' >/dev/null
rp PUT /signing-keys/$KEY/trust '{"productMajorId":"'$MAJOR'","trustedSinceVersion":"1.0.0"}' >/dev/null
rp POST /signing-keys/$KEY/eligibility '{"productMajorId":"'$MAJOR'","eligible":true}' >/dev/null
```

## 5. Check one licence, then go on sale

Each offer's page in **Admin > Offers** shows what its licence will say. Then change `_ls:activate` from `no` to `yes` in the CSV and import it again:

```zsh
sed 's/,public,no,/,public,yes,/' docs/catalogue/custodia.csv > /tmp/custodia-on-sale.csv
npm run catalogue:import -- /tmp/custodia-on-sale.csv --apply
```

Publish one offer at a time from its page instead if you prefer.

## 6. Prove it

1. Order the free trial at `/store/products/custodia`. It needs no card.
2. Open the email, sign in, and download `licence.json`.
3. Put it on a Custodia 1.0.0 server (`/config/licence.json` with Docker). **Server settings** shows your organisation and 5 users, without a restart.
4. Buy Small Business with a real card, check it the same way, then refund it in Stripe.

## Not on sale

Standalone ($299): Custodia's own documentation says not to sell it until its licensing is built.

## Good to know

- Custodia never contacts this server. Refunding or revoking a licence doesn't switch off an installed file; the customer is asked to remove it.
- Changing a user limit makes a new file under the same licence ID. The customer downloads it and replaces the old one.
- To stop sales, see [Taking an offer off sale](operations.md#taking-an-offer-off-sale).
