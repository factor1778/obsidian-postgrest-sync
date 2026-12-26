# TODO — PostgREST Sync Plugin

> **Status (2026-07-01):** Phases 0–7 complete and **verified against a real
> two-device setup** (salt agreement, restore-with-names, backup rotation,
> restore binding, mass-push guard modal, orphan prune — all exercised live).
> 55/55 tests, build clean. Desktop (macOS) in production use. Next up:
> Phase 8 (iOS) and Phase 9 (community store release — can proceed
> desktop-only, independent of iOS).

## Phase 0 — Project scaffolding ✅
- [x] Initialize Obsidian plugin project (TypeScript + esbuild, `manifest.json`, `package.json`, `tsconfig.json`)
- [x] Repo layout: `src/main.ts`, `src/settings.ts`, `src/crypto.ts`, `src/api.ts`, `src/sync.ts`
- [x] Test setup (vitest installed; eslint/prettier deferred)
- [x] Example SQL migration for the `notes` table (`sql/001_init.sql`, grants commented)
- [ ] (optional) eslint + prettier

## Phase 1 — Settings & config ✅
- [x] Settings tab: PostgREST base URL, JWT secret (HS256) / role, custom HTTP headers (Name: value lines for Cloudflare Zero Trust), sync interval, exclude prefixes, encryption passphrase (persisted in plugin settings)
- [x] Passphrase handling: auto-generates KDF salt + encrypted verifier on change; “Check” button validates passphrase
- [x] Warning about plaintext data.json shown in UI
- [ ] Validate config / “Test connection” command (moves to Phase 3 with the API client)

## Phase 2 — Crypto module (`src/crypto.ts`) ✅
- [x] Key derivation: PBKDF2-HMAC-SHA256 (310k iterations, OWASP 2023) + per-vault random salt → AES-256 key (WebCrypto)
- [x] Encrypt/decrypt: AES-256-GCM, random 12-byte IV per note, base64 envelope
- [x] Passphrase verifier (`makeVerifier` / `verifyPassphrase`)
- [x] Unit tests: round-trip, tamper detection, wrong-key rejection, determinism, verifier (7/7 passing)

## Phase 3 — PostgREST API client (`src/api.ts`) ✅
- [x] JWT generation/signing (HS256 via WebCrypto HMAC; `role`, `iat`, `exp` claims; cached, re-signed 60s before expiry)
- [x] Request layer: `Authorization: Bearer` + custom headers (Zero Trust passthrough), error mapping (401/403 → auth-specific message, PostgREST error codes surfaced)
- [x] CRUD helpers: `upsert` (merge-duplicates), `listSince` (watermark, ordered), `softDelete` (tombstone)
- [x] "Test connection" button in settings (uses `requestUrl` adapter, CORS-safe)
- [x] 8 API tests with mocked fetch (15/15 total passing)

## Phase 4 — Vault scanner & sync engine (`src/sync.ts`, `src/state.ts`) ✅
- [x] Initial full push: scan vault (`.md` files only), skip excludes (`.obsidian/`, `.trash/`)
- [x] Local state store (`src/state.ts`): UUID ↔ path mapping (local only), content hashes, watermarks — persisted to `sync-state.json`
- [x] Rename detection (local-only): moved file with matching hash keeps its UUID
- [x] Pull: watermark-based, decrypt, LWW overwrite of unmodified local files; unknown remote notes → `synced/<uuid>.md`
- [x] Push: content-hash change detection, encrypt + upsert with `rev + 1`
- [x] Delete propagation via tombstones (both directions)
- [x] Obsidian adapters (`src/vault-adapter.ts`) + “Sync now” command + status bar
- [x] 10 engine tests with in-memory vault/API/storage (25/25 total passing)

## Phase 5 — Live sync & merge ✅
- [x] Sync triggers: `vault.on('create'/'modify'/'delete'/'rename')` debounced (30s quiet period) + periodic reconciliation interval (configurable, default 5 min, restarts on setting change); suppressed while a sync cycle is running
- [x] Conflict detection: local modified since last sync AND remote newer → conflict
- [x] Conflict resolution: LWW + conflicted copy (`path (conflict-<device>.md)`); 3-way text merge deferred
- [x] Sync status bar (last sync time, errors) + notice summary

## Phase 6 — Hardening & UX
- [x] Failure handling: exponential backoff on event-triggered syncs after failures (30s → capped 30 min); no data loss (hash-based push re-sends everything pending); per-note errors surfaced in report + console
- [x] Manual commands: "Sync now" ✅, "Re-encrypt all notes (after passphrase change)" ✅ (modal asks old passphrase; tombstones skipped)
- [x] Security review: audited — no content/keys/passphrases in logs or notices; findings documented in AGENTS.md
- [x] Secrets moved to Obsidian SecretStorage (keychain, encrypted at rest): passphrase, JWT secret, custom headers; auto-migration from legacy plaintext data.json; minAppVersion 1.11.5
- [x] Fixed SecretComponent misuse: it's a secret-name SELECTOR (onChange returns the name); settings now store secret names (jwtSecretName/passphraseSecretName/headersSecretName) and values are fetched via getSecret(name)
- [x] Encrypted paths (`path_enc` column): restore-with-names on fresh installs, rename propagation, legacy fallback to synced/<uuid>.md, auto-backfill; migration sql/002_add_path_enc.sql; friendly PGRST204 error if migration not applied (37/37 tests)
- [x] Shared KDF salt via `sync_meta` table (multi-device key agreement): first device publishes, fresh devices adopt, mismatch warning; migration sql/003_sync_meta.sql (39/39 tests)
- [ ] Large vault handling (batching/parallelism on initial push) — deferred until tested with a real vault
- [x] "Force push all notes" command (re-encrypt + re-upload everything with the current key) — repairs rows orphaned by a foreign/stale key; also publishes/validates the shared KDF salt
- [x] README with Postgres/PostgREST setup instructions (roles, grants, jwt-secret, schema, migrations, recovery runbook, troubleshooting)

## Phase 7 — Production safety rails ✅ (all verified live on the real server)
- [x] Watermark only advances when every pulled row processed cleanly (failed rows retried next sync); idle syncs are true no-ops (state file only written when something changed — a deleted state can't be resurrected by a background poll)
- [x] Mass-push guard: a stateless device pushing ≥25 "new" files while the server already holds rows prompts a confirm modal (prevents duplicate-note storms from a state reset); cancelling leaves the device stateless so the guard keeps firing. Fixed in live testing: the `requestUrl` transport dropped response headers → `count()` saw no `Content-Range` → returned 0 → guard silently skipped. Transport now forwards headers; `count()` returns -1 (unknown → confirm) instead of 0 when the header is missing.
- [x] State backup rotation: `sync-state.json.bak` written on each save; load falls back to it if the main file is missing
- [x] Pull-driven restore (restore binding, direct at pull time): a stateless device re-binds local files to existing server rows when the decrypted path AND content hash match — no temp `synced/` copies, no duplicate rows, no confirm modal. (Superseded the `vault_id` plan: the shared `kdf_salt` already makes one schema = one vault.)
- [x] Orphan-row prune command ("Prune unknown server rows"): hard-deletes rows no device claims, with preview + confirm modal and a 60s recency grace
- [x] "Live sync" settings toggle (event-driven + periodic on/off) for manual-only mode — makes guard/restore testing deterministic
- [ ] (deferred) Per-vault `vault_id` — only meaningful for multiple vaults per schema, which the shared-salt design precludes; revisit only if that requirement ever appears

## Phase 8 — iOS / Obsidian mobile

### Distribution & compatibility gates
- [ ] Flip `manifest.json` `isDesktopOnly` to `false` (only after the checks below pass)
- [ ] Verify **SecretStorage on mobile**: which Obsidian mobile version supports `SecretComponent`/`getSecret` (mobile releases lag desktop; `minAppVersion 1.11.5` is a desktop number) — if unsupported on target iOS versions, decide the fallback (warn-and-store-in-data.json regression vs. requiring a newer mobile build)
- [ ] Audit every Obsidian API used for mobile availability: `vault.on` events, `DataAdapter` (read/write/remove/exists), `Modal`, `Notice`, `Setting` toggles, `SecretComponent`, status bar
- [ ] Bundle portability: esbuild CJS/es2022 with no `node:` imports (verified) — re-verify per release; plugin-directory submission requirements if ever published publicly

### Runtime verification on iOS (WKWebView/Capacitor)
- [ ] WebCrypto `crypto.subtle` availability in the iOS runtime; **measure PBKDF2-310k** key derivation time on a recent iPhone (if too slow: options are fewer iterations — which forces a re-encrypt migration — or Argon2id WASM; decide with data, not guesses)
- [ ] `requestUrl` on iOS: TLS trust — if the PostgREST endpoint uses an internal CA, iOS won't trust it by default (install a CA profile on the device, or front the endpoint with a publicly trusted cert, e.g. Cloudflare proxy)
- [ ] Keychain-backed secrets persist across app restarts on iOS
- [ ] UI on small screens: MassPush/Prune/OldPassphrase modals, settings tab with secret selectors, passphrase entry (keyboard quirks)
- [ ] iCloud Drive vaults: `.obsidian` inside the iCloud container; adapter reliability; interaction between iCloud's own file sync and plugin sync

### Lifecycle differences (biggest behavioral gap)
- [ ] iOS suspends apps: **no background sync** — the reconciliation interval only runs while foregrounded. Design + document expected behavior: sync on app launch, on foreground resume, and debounced on vault events while open
- [ ] App killed/suspended mid-sync: verify resumability (upserts are merge-duplicates and pushes are hash-based — should be idempotent; test a hard kill during a large pull/push)
- [ ] Optional: cellular/data-saver awareness (pause or defer sync on metered connections)

- [ ] On-device testing
- [ ] iPhone test vault (iCloud or on-device) + full Mac ↔ iPhone matrix
- [ ] Re-run the Phase 7 rail tests on mobile: guard modal rendering, state backup rotation, restore binding, prune
- [ ] Performance: initial full pull/push on device (time + memory), large-note handling, battery impact of the 30s debounce + interval

## Phase 9 — Community plugins store release

Goal: list **PostgREST Sync** in the official Obsidian Community directory
(installable in-app from `community.obsidian.md`). Process verified against
the current official docs (docs.obsidian.md/plugins/releasing +
community-directory). Desktop-only submission is allowed — iOS (Phase 8) can
follow via a later release.

### Repository & metadata prerequisites
- [ ] `git init` + initial commit → push to a **public GitHub repo** (Obsidian requires public source; repo is currently not version-controlled)
- [ ] Add a **LICENSE** file (package.json already declares MIT — add the matching `LICENSE` text; decide and be consistent)
- [ ] `manifest.json`: fill `author` (currently empty) + `authorUrl` (valid URL — repo or personal site); keep `minAppVersion: 1.11.5` (accurate — SecretStorage requirement); pick starting `version` (0.1.0 vs 1.0.0)
- [ ] `package.json`: add `repository` + `author` fields to match the manifest; `build` script already exists (the directory scanner runs `build` → `build:plugin` → `compile`, in that order)
- [ ] Check **id uniqueness**: search the community directory for `postgrest-sync` conflicts before submitting
- [ ] `isDesktopOnly: true` for the first release (flip to `false` after Phase 8 — that's a manifest change needing a new release + re-review)

### Release artifacts (what Obsidian actually installs)
- [ ] Create GitHub release `v0.1.0` with **`main.js` and `manifest.json` as individual release assets** (NOT zipped/bundled — the PR template explicitly checks this); `styles.css` only if one exists (we have none)
- [ ] **Build verification**: the directory rebuilds from source (`npm run build`) and compares against the released `main.js` — keep the build reproducible: committed `package-lock.json` (exists ✓), pinned esbuild/tsc versions, no timestamps/nondeterminism in the bundle
- [ ] Add the official **GitHub Actions release workflow** (`.github/workflows/release.yml` — builds on tag push, attaches assets) so releases are never manual/error-prone; include `npm test` in CI
- [ ] Source must stay readable — reviewers read the TypeScript (no obfuscation; current unminified esbuild bundle is fine)

### Submission (obsidianmd/obsidian-releases)
- [ ] Fork `obsidianmd/obsidian-releases`, add the entry to `community-plugins.json` (id, name, author, description, repo — listing order rules apply)
- [ ] Open the submission PR: only `community-plugins.json` may be modified, allow maintainer edits, complete the PR template checkboxes ("tested on…", "release contains all required files as individual files…")
- [ ] Automated review scans four sections — **Manifest, Releases, Source code, Build verification** (Error/Warning/Recommendation/Pass each); fix errors, publish a new release to re-trigger the scan
- [ ] Expect reviewer questions about: network behavior (README documents it — only the user-configured PostgREST server + optional Zero Trust headers), secret handling (OS keychain via SecretStorage; audited in AGENTS.md), and that no telemetry exists
- [ ] Optional: join the **beta plugins** list first if you want in-app installs before full directory acceptance
- [ ] Add **screenshots** to the repo + README (the listing page renders a README excerpt; relative images are rewritten to the repo)

### Post-acceptance maintenance
- [ ] Updates: bump `version` in manifest.json + package.json → tag `vX.Y.Z` → CI releases new assets; the repo's `manifest.json` determines the latest version — **only the initial submission goes through review**, later releases are picked up automatically
- [ ] If `minAppVersion` ever changes: update the `community-plugins.json` entry via PR
- [ ] Keep a CHANGELOG; triage GitHub issues on the public repo
- [ ] Watch for review-criteria changes in the Obsidian developer docs

### Nice-to-have (not required)
- [ ] `fundingUrl` in manifest only if/when a donation channel exists (reviewers flag it otherwise)
- [ ] Consider a short demo GIF/screen recording linked from the README

## Decisions (settled)
1. ~~Passphrase saved in plugin settings (plaintext `data.json`)~~ **Superseded (Phase 6):** passphrase, JWT secret, and custom headers live in Obsidian SecretStorage (OS keychain, encrypted at rest); `data.json` holds only non-secret config.
2. Stable UUID per note; paths hidden from server (no path column); rename = local mapping update only.
3. Event-driven sync + 5-min periodic reconciliation.
4. Attachments deferred (v2+).
5. HS256 symmetric JWT (no Ed25519).
6. Whole-file encryption (incl. frontmatter); paths never leave device; excludes `.obsidian/` + `.trash/` by default.
7. Multi-device sync via LWW + conflict copies.
8. Phase 1 desktop (macOS) — **done, in production use**; Phase 2 iOS → tracked as Phase 8 above.