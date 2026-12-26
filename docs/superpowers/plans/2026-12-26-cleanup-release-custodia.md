# Clean up, release 1.0.0 and hand licensing to Custodia

> **Paused on 26 December 2026, not started.** Only this file has been added: no branches, issues or review threads have been touched. The plan has not been approved yet, so confirm it with the owner before starting.

**Where things stand:** the code for #99 to #103 is already on `dev` (PRs #105 to #112), but not on `main` or in production. #98 and #104 still need staging and production checks. There are no open PRs, extra worktrees or stashes.

## 1. Clean up
- Delete 8 local and 15 remote branches, leaving only `dev` and `main`. All are merged except `feat/link-stripe-products`, which PR #92 replaced and says it includes.
- Mark 12 Codex threads on PRs #108 to #112 as resolved, after confirming each fix in the code. Two on #95 were never answered; see PR 2.
- Comment on #99 to #103 with evidence for each checkbox. Close them when `dev` reaches `main`, and list anything unproven instead of ticking it.

## 2. How each PR runs
- Branch from an up-to-date `dev`, push, open one PR into `dev`, then comment `@codex review`.
- Check each finding, fix the real ones, reply, resolve and ask again. Merge only when Codex and CI both pass on the latest commit.
- Delete the branch locally and remotely before starting the next. GitHub's auto-delete stays off because it could delete `dev` after a release.

## 3. PRs, in order
1. **Tidy:** put these rules in `CLAUDE.md`, archive `OVERNIGHT-REPORT.md`, and remove `products.csv.bak` if it holds nothing unique.
2. **Store names (#95):** show each product's own edition name, not the generic one. Check whether two offers can still look identical in the selector, and fix that if so. Add tests.
3. **Custodia handoff:** see section 4.
4. **Custodia check in CI:** run its real licence verifier on every PR, pinned to a commit. This edits `ci.yml`.
5. **Release:** fill in the changelog (empty since rc.1), update `STATUS.md` and set the version. Then open the `dev` to `main` PR, with the same Codex loop.

## 4. Handoff for Custodia's Claude
- One file, `docs/integrations/custodia-handoff.md`, that you can paste in: licence format, editions and limits, signed test files, error cases, buying and renewal flow, and acceptance tests.
- Custodia already verifies licences and counts seats. It still needs your production public key, our test files in its tests, and docs that no longer say "proposed". This covers its #14 and #36.
- First, rerun `scripts/custodia-rehearsal.sh` against its current `dev`, which has changed since the last run.

## 5. Version and next work
- **1.0.0**, tagged on `main` after staging passes. If staging isn't ready, tag `1.0.0-rc.2` instead. I won't deploy to production.
- Then open issues for 1.1: Hono 5 and other major upgrades, admin passkeys, and Custodia Standalone licences.

## Waiting on the owner
None of these can be provided yet:
- **Staging database and secrets** (`docs/runbooks/go-live.md`, step 1). Blocks 1.0.0, #98 and #104. Without them the release is `1.0.0-rc.2`.
- **Custodia prices** in USD, EUR, GBP, CAD, NZD, SGD, HKD, JPY, CNY and CHF (`docs/catalogue/custodia.csv`). Blocks selling the paid editions.
- **Production signing key** for Custodia. Until it exists, the handoff marks the key as pending.
- **Posting the handoff** as an issue in the public Custodia repo. Not answered; assume no.

Not blocked: section 1, PRs 1 to 4, and PR 5 as `1.0.0-rc.2`.

## Picking this up again
Facts as of `dev` at `733309e`. Recheck them first, because they may have changed.
- **Local branches to delete (8):** `chore/ci-baseline`, `feat/concurrent-user-sales`, `feat/launch`, `feat/monochrome-themes`, `feat/portal-admin`, `feat/public-site`, `feat/server-licence-protocol`, `feat/stripe-commercial-readiness`.
- **Remote branches to delete (15):** those 8, plus `codex/curated-storefront`, `codex/header-footer-polish`, `codex/interface-refinements`, `codex/remove-billing-hint`, `feat/csv-catalogue-import`, `feat/link-stripe-products` (tip `d754a3a`, the only one not fully merged) and `rewrite/cloudflare-workers`.
- **Unresolved Codex threads (14):** #95 has 2, #108 has 1, #109 has 5, #110 has 2, #111 has 3 and #112 has 1. All but the two on #95 have a reply saying they are fixed.
- **#95, edition names:** still present. `src/services/catalogue.ts` sets `edition: c.edition_name` (generic) where the product's own `display_name` was expected.
- **#95, identical options:** not checked yet. Start at `licenceLabel()` in `src/views/store-offer.ts`.
- **Custodia:** its `dev` was at `1226a4e`. `TrustedKeys.All` in `src/Custodia.Infrastructure/Licensing/Licence.cs` has no production key. The text that the rehearsal script edits still appears to match, but the script has not been rerun.
- **No tests were run** while writing this plan. The last CI run on `dev` passed on 24 December.
