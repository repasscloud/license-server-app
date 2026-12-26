# Custodia test kit

Sample licences for trying a **test build** of Custodia without buying anything. The key is public test material: anyone can sign with it, so never release a build that trusts it.

1. In a local Custodia checkout, add the line from `TrustedKeys.test-build.cs.txt` to `TrustedKeys.All` in `src/Custodia.Infrastructure/Licensing/Licence.cs`, and build.
2. Copy one `licence-*.json` file to the server as `licence.json` (`Licence__FilePath`; `/config/licence.json` with Docker).
3. No restart is needed. **Server settings** shows the licence.

| File | Users at once | Ends |
| --- | --- | --- |
| `licence-small-business.json` | 5 | never |
| `licence-business.json` | 25 | never |
| `licence-professional.json` | 100 | never |
| `licence-enterprise.json` | unlimited | never |
| `licence-trial.json` | 5 | 1 January 2030 (a real trial lasts 14 days) |

`node scripts/custodia-test-kit.ts` rebuilds the files. For production, replace the line with the public key exported from **Signing keys** in the admin portal.
