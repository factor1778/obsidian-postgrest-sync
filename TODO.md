# TODO — PostgREST Sync Plugin

> **Status (2026-12-28):** Phases 0–9 complete. **Plugin is LIVE in the Obsidian
> Community directory** (community.obsidian.md, v0.1.2, mobile-capable).
> 127/127 tests, build clean. Desktop (macOS) + iOS in production use.
> Conflict-merge mechanism (Phase 8.5) device-validated. Releases: `gbumptag`
> → push → CI → the directory picks up updates automatically.

## Phase 0 — Project scaffolding ✅
- [x] Initialize Obsidian plugin project (TypeScript + esbuild, `manifest.json`, `package.json`, `tsconfig.json`)
- [x] Repo layout: `src/main.ts`, `src/settings.ts`, `src/crypto.ts`, `src/api.ts`, `src/sync.ts`
- [x] Test setup (vitest installed; eslint via `eslint-plugin-obsidianmd` — the directory's own review rule set — `npm run lint`; prettier still deferred)
- [x] Example SQL migration for the `notes` table (`sql/001_init.sql`, grants commented)
- [x] eslint (`eslint-plugin-obsidianmd`, `npm run lint`, error-free — added for the directory review)
- [ ] (optional) prettier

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
- [x] **SecretStorage on mobile — RESEARCHED (Aug 2026 forum thread 117793):** the API works on mobile (1.11.4+), but on some mobile versions the store is **device-wide, not vault-scoped** — two vaults on one device with the same secret name overwrite each other. Fixed by "Vault-specific Keychain" in **mobile 1.16.2**. **Decision: no namespacing** (implemented, then reverted) — secrets are device-local, so names can only collide between vaults on the *same* device running *pre-1.16.2* mobile. That's user responsibility: use distinct secret names per vault, or update Obsidian. Document this in the README's mobile section when Phase 8 lands.
- [x] Static mobile checklist (official self-critique): **no top-level Node modules** (fs/path/electron) ✓ verified; **no regex lookbehind** (iOS <16.4 safe) ✓ verified; bundle is portable es2022 CJS ✓
- [ ] Audit every Obsidian API used for mobile availability: `vault.on` events, `DataAdapter` (read/write/remove/exists — mobile uses `CapacitorAdapter`, same interface), `Modal`, `Notice`, `Setting` toggles, `SecretComponent`, status bar — test via desktop mobile emulation: `this.app.emulateMobile(true)` in devtools console
- [ ] Bundle portability re-verified per release; plugin-directory submission requirements if ever published publicly

### Runtime verification on iOS (WKWebView/Capacitor)
- [x] WebCrypto `crypto.subtle` works on iPhone; **PBKDF2-310k ≈ 1s** (measured Aug 2026, device test 4) — no iteration reduction needed
- [x] `requestUrl` TLS — endpoint uses a **valid Let's Encrypt cert** (trusted by iOS by default); no CA profile needed (the "internal CA" worry was unfounded)
- [x] Keychain-backed secrets persist across app restarts on iOS (test 2: force-quit + reopen ✓)
- [x] UI on small screens: readable and tappable (test 8 ✓)
- [ ] iCloud Drive vaults: `.obsidian` inside the iCloud container; adapter reliability; interaction between iCloud's own file sync and plugin sync

### Lifecycle differences (biggest behavioral gap)
- [x] **Foreground/launch sync — implemented + device-verified:** iOS/Android suspend backgrounded apps (no background execution). Shipped: `visibilitychange` listener (mobile only) → **10s** catch-up sync on foreground resume; **immediate** sync on save/modify and cold start (leading-edge `requestSync`, bursts coalesce into one trailing sync). Device test 1 ✓ (background iOS → edit Mac → foreground → synced ~10s).
- [x] App killed/suspended mid-sync: verified resumable (device test 3: force-quit during force-push → clean recovery; pushes idempotent).
- [ ] Optional: cellular/data-saver awareness (pause or defer sync on metered connections)

### Device test matrix (Mac ↔ iPhone, Aug 2026)
- [x] 1. Resume sync (background iOS → edit Mac → foreground → ~10s catch-up) ✓
- [x] 2. Force-quit + reopen: cold-start sync + keychain persistence ✓
- [x] 3. Kill mid-force-push → clean recovery ✓
- [x] 4. PBKDF2 ≈ 1s ✓ — *this test exposed the salt-wipe bug (Clear + refreshVerifier regenerated `kdfSalt`, diverging from the server salt). Fixed: settings UI never wipes/regenerates the salt; `runSync` is the only writer; added "Reset encryption salt" repair action (confirmed modal, keeps key-independent sync state).*
- [x] 5. Delete propagation iOS → macOS (tombstones) ✓
- [ ] 6. Concurrent edits from different bases — **FAIL (original): loser's version silently overwritten on the loser's device.** Root cause: the pull adopt-branch ("local unmodified → take remote") couldn't distinguish a fast-forward from a sibling overwrite. **FIX IMPLEMENTED (version lineage):** each push carries a random `version_id` + `parent_version_id` (zero-knowledge safe — random UUIDs, never content hashes); state records the version id; on pull, an incoming edit whose parent ≠ my version → my version is kept as a conflict copy on MY device before adopting. Fast-forwards + legacy rows (no lineage) adopt silently. Also fixed: own-device rows no longer create spurious conflict copies (create-then-edit bug) + single timestamp per push. **60/60 tests incl. 3 lineage scenarios. REMAINING: apply `sql/004_add_version_lineage.sql` + `NOTIFY pgrst, 'reload schema';` on the server, deploy the new build to both devices, re-run the test-6 scenario.** *Note: debouncing neither fixes nor worsens this — the race is edit-order-based, not timing-based.*
- [x] 7. **Overnight idle / battery — PASS** (user: ~3 h in background, **no battery impact** — Obsidian does not appear in the iOS battery-usage list at all. Confirms the design goal: iOS suspends the app and the plugin does zero background work — sync only runs on launch, foreground resume, and vault events while open)
- [x] 8. Small-screen UI ✓

- [ ] On-device testing
- [ ] iPhone test vault (iCloud or on-device) + full Mac ↔ iPhone matrix
- [ ] Re-run the Phase 7 rail tests on mobile: guard modal rendering, state backup rotation, restore binding, prune
- [x] Performance: initial full pull/push on device (time + memory), large-note handling, battery impact of immediate syncs + resume catch-up + interval — **battery: no impact** (test 7); PBKDF2 ~1 s; ~44-note full sync is instant

## Phase 8.5 — Conflict merge mechanism (MVP implemented — device validation pending)

Goal: a "Merge conflicts" command that pairs `X (conflict-<id8>).md` copies with
their base note `X.md` and merges them — automatically where clean, asking the
user per-change where they overlap. **Core problem: a real 3-way merge needs the
common ancestor (base), which is stored nowhere** — solution: a local sidecar
written at conflict-creation time (plugin folder; never synced; zero-knowledge
untouched — no content hashes or plaintext leaves the device beyond the vault
itself). Existing conflict copies have no base → pick-a-side fallback only.

- [x] **Conflict-copy lifecycle fix — DONE:** copies were being re-uploaded as duplicate notes on the next sync (untracked files). Now excluded from push / rename-matching / tombstones (`CONFLICT_COPY_RE` in sync.ts); renaming one to a normal name promotes it to a synced note.

> Sizing note: no day-estimates — implementation here is minutes-to-a-session per item;
> what actually takes calendar time is **decision points** (sidecar format, auto-merge
> aggressiveness, promotion semantics) and **user validation loops** (device tests,
> observing real conflicts). The merge algorithm's edge cases (overlapping hunks,
> frontmatter) are the only genuinely fiddly piece.

- [x] Detection + pairing: `collectConflicts` (src/merge-conflicts.ts) scans for
  conflict copies, pairs with base note (index `base_path`, else derived by
  stripping the suffix), prunes vanished entries; edge cases: base deleted
  (delete-copy/keep-copy options), multiple copies per base (one per device by
  naming), folders (path math), legacy copies pre-index (entry=null →
  pick-a-side only)
- [x] Sidecar base at conflict time: `BaseStore` (src/merge-bases.ts) keeps the
  last-synced version's content per note (`<plugin>/merge-bases/<uuid>.json`),
  written on every version change (push/pull-adopt/forcePush), deleted on
  tombstone/remote-delete. **Key design:** the base CONTENT is snapshotted into
  the conflict index entry (`base_content`) at conflict time — our own push
  later in the same sync overwrites the sidecar, so the base must travel with
  the entry. `base_version_id`/`base_content` set only when the incoming edit
  verifiably branched from our version; sibling overwrites and diverged parents
  get null (pick-a-side)
- [x] Auto-merge engine: line-based diff3 via `node-diff3` (pure JS, zero deps,
  bundles safe for iOS — verified). NEVER GUESS: overlapping hunks AND adjacent
  hunks (no unchanged separator line) report conflict → pick-a-side. 15 edge-case
  tests (deletions, empty base, unicode/emoji, frontmatter, trailing newlines)
- [x] Cleanup + state integration: merged/kept note pushes as a normal new
  revision — state re-parented to the conflict-time row (`row_version_id`) with
  the row's content hash, so other devices see a fast-forward (no spurious
  sibling conflicts); conflict copy + index entry deleted; Notice summary
- [x] Command palette action "Merge conflicts" (id `merge-conflicts`): auto-merges
  clean ones, then a Modal (Keep left / Keep right / Skip per conflict, with
  origin + timestamp per side; delete-copy/keep-copy when the base is missing);
  holds the `syncing` flag during the operation so state load/save can't race a
  background sync; flushes a sync after resolution
- [x] **Resolution propagation** (found in device validation): conflict copies are
  local artifacts, so nothing told the OTHER device a conflict was resolved.
  Sync-time reconciliation: when a pulled row's `version_id` moves past the
  index entry's `row_version_id` (resolved/superseded on another device) or the
  row is tombstoned, the device removes the stale conflict copy + entry
  (summary shows 🧹N). Regression tests: propagation fast-forward, open conflict
  survives unchanged-server re-pull, tombstone clears the copy
- [ ] **DEVICE VALIDATION — USER**: fresh two-device conflict → auto-merge when
  edits are in different regions; Modal pick-a-side when they overlap; legacy
  conflict copies (pre-feature) show best-effort labels and resolve pick-a-side;
  resolved note propagates to the other device without a conflict copy there
  (version guard + propagation fix are in the pending build)
- **MVP = the five items above** (auto-merge + manual fallback for overlapping hunks)
- [ ] Interactive resolution UI: per-hunk Modal (base/ours/theirs panes; Use mine / Use theirs / Keep both) — genuinely more work (custom diff UI + mobile ergonomics). **Defer until real conflict frequency is known** — if auto-merge covers ~90% of conflicts, the diff UI may never pay for itself
- [ ] Mobile-friendly resolution view (list-of-hunks layout for small screens)

Out of scope (decided): word-level diff / YAML frontmatter key-level smart merges.

## Phase 9 — Community plugins store release ✅ LIVE (Dec 2026, v0.1.2)

Goal: list **PostgREST Sync** in the official Obsidian Community directory
(installable in-app from `community.obsidian.md`). **DONE — published via
community.obsidian.md.** The old fork+PR flow via `obsidianmd/obsidian-releases`
is retired — that repo is now a read-only hourly mirror (PRs disabled; the
fork+PR docs floating around are stale). Submitting mobile-capable directly
(`isDesktopOnly: false` — Phase 8 iOS-verified; no Node/Electron APIs, so
mobile is legitimate per the submission requirements). Release flow: GitLab
(source of truth) → push mirror → GitHub (public) — see `RELEASING.md`.

### Repository & metadata prerequisites
- [x] Public repo — **done:** GitLab `home-lab-group/obsidian-postgrest-sync` (private, source of truth, `origin`) + push mirror → GitHub `factor1778/obsidian-postgrest-sync` (public, release channel); flow documented in `RELEASING.md`
- [x] Add a **LICENSE** file (MIT — file added, matches package.json declaration)
- [x] `manifest.json`: `author: factor1778` + `authorUrl: https://github.com/factor1778`; `minAppVersion: 1.11.5` kept (accurate — SecretStorage requirement); starting `version: 0.1.0`
- [x] `package.json`: `author` + `repository` + `homepage` added, matching the manifest; `build` script exists (the directory scanner runs `build` → `build:plugin` → `compile`, in that order)
- [x] Check **id uniqueness** — verified against the live directory (12,277 plugins): `postgrest-sync` is free. Note: a look-alike `postgres-sync` (lanjak) is listed — different id/scope (plaintext + embeddings, no zero-knowledge); be ready for a reviewer question on the difference (ours: E2E encryption, path privacy, lineage conflict preservation)
- [x] `isDesktopOnly` — **decided: `false` from the first release** (mobile-capable directly; Phase 8 device-verified — no desktop-only-first detour)

### Release artifacts (what Obsidian actually installs)
- [x] GitHub release **`v0.1.0` published** via the workflow — assets verified: `main.js` (66 KB) + `manifest.json` as individual files; released manifest version matches the tag, `isDesktopOnly: false`
- [ ] **Build verification**: the directory rebuilds from source (`npm run build`) and compares against the released `main.js` — keep the build reproducible: committed `package-lock.json` (exists ✓), pinned esbuild/tsc versions, no timestamps/nondeterminism in the bundle
- [x] **GitHub Actions release workflow** (`.github/workflows/release.yml` — on v-less semver tag (`*.*.*`; a guard step rejects `v*` tags, enforcing the store convention that tag == manifest.version): `npm ci` → `npm test` → build → attaches `main.js` + `manifest.json` as individual assets); fires on GitHub when the tag propagates from the GitLab mirror
- [ ] Source must stay readable — reviewers read the TypeScript (no obfuscation; current unminified esbuild bundle is fine)

### Submission (community.obsidian.md — the fork+PR flow is retired)
- [x] **Published via community.obsidian.md** (sign in with an Obsidian account → link GitHub → add plugin) — live at v0.1.2; `obsidianmd/obsidian-releases` is now a read-only mirror (PRs disabled)
- [x] In-app browser list (`community-plugins.json` asset) regenerates on Obsidian's schedule after publication
- [ ] Automated directory review (Manifest / Releases / Source / Build) — watch the directory for guidance; fix errors by updating the repo + a new incremented release (`gbumptag` → push)
- [ ] If questions arise: network behavior (README documents it — only the user-configured PostgREST server + optional Zero Trust headers), secret handling (OS keychain via SecretStorage; audited in AGENTS.md), no telemetry; look-alike `postgres-sync` (plaintext + embeddings vs our E2E encryption + path privacy)
- [ ] Optional: add **screenshots** to the repo + README (the listing page renders a README excerpt; relative images are rewritten to the repo)

### Post-acceptance maintenance
- [ ] Updates: `gbumptag manifest.json version` → push (`main` + v-less tag) → CI releases new assets; the repo's `manifest.json` at HEAD determines the latest version — later releases are picked up automatically (no review)
- [ ] If `minAppVersion` ever changes: update it in the repo manifest (the directory reads HEAD); listing description edits happen on community.obsidian.md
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