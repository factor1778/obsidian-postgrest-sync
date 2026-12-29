# PostgREST Sync — Obsidian Vault Backup Plugin

## Project Summary

An Obsidian plugin that **backs up and syncs an Obsidian vault to a PostgreSQL database exposed via PostgREST**. The database is **zero-knowledge**: the plugin encrypts note content before upload and decrypts after download; the server only ever sees ciphertext.

Reference docs:
- PostgREST v16: https://docs.postgrest.org/en/v16/
- Auth (JWT): https://docs.postgrest.org/en/v16/references/auth.html

## Requirements

### 1. Authentication (JWT)
- Requests authenticate via `Authorization: Bearer <jwt>` header.
- The plugin must be able to **sign and generate JWTs** client-side (per PostgREST auth docs):
  - Symmetric: `jwt-secret` (HMAC) → sign with **HS256/HS384/HS512** client-side using the shared secret.
  - Asymmetric (optional, later): RS*/ES*/EdDSA with a private key; support `kid` header.
  - JWT must include a `role` claim (maps to a Postgres role via user impersonation).
  - Include `iat`/`exp` claims (PostgREST validates `exp`, `iat`, `nbf` with 30s clock skew).
- Token refresh/re-sign before expiry.

### 2. Custom HTTP headers
- Setting for arbitrary extra headers attached to every request (e.g. Cloudflare Zero Trust service token / `CF-Access-Client-Id` + `CF-Access-Client-Secret` passthrough).

### 3. Zero-knowledge encryption at rest
- All note content is **encrypted client-side** before it reaches the database.
- Plugin encrypts on push, decrypts on pull. Database stores only ciphertext (never plaintext).
- Envelope format: random per-note IV/nonce + AES-256-GCM (authenticated encryption) + ciphertext + auth tag.

### 4. Key derivation
- Encryption key is **derived from a user passphrase** (no key stored server-side).
- Implemented: **PBKDF2-HMAC-SHA256** (310k iterations, OWASP 2023) + random salt → AES-256 key.
- **Salt is shared via the DB** (`sync_meta` table, key `kdf_salt`): it is not secret, and every device must derive the same key from (passphrase, salt). First device to sync publishes its local salt; devices with nothing synced yet adopt the server salt; a device with existing notes keeps its local salt and warns on mismatch. Salt mismatch across devices was a real bug (fresh installs generated their own salt → nothing decrypted). Migration: `sql/003_sync_meta.sql`.
- Verifier ciphertext stays in local `data.json` (regenerated when the salt changes).

### 5. Timestamps, live sync & merge
- Each note row carries timestamps (see schema suggestion below).
- **Sync model (suggestion — to review):**
  - `updated_at` on every row; plugin polls (or uses a notification mechanism) on an interval / on vault change.
  - Track a **last-synced watermark** per device; pull rows where `updated_at > watermark`.
  - **Merge strategy (suggestion): last-writer-wins (LWW) on `updated_at`**, with conflict detection:
    - Each device has a `device_id`; row keeps `device_id` of last writer + `rev` counter.
    - If remote `updated_at` > local mtime AND local changed since last sync → **conflict**: keep both (e.g. write `note (conflicted copy).md`) or surface a merge prompt. Start with LWW + conflict copy; consider CRDT/3-way merge later.
    - **Conflict copies are local artifacts, never synced.** Files matching ` (conflict-<id8>).md` are excluded from push, rename-matching, and tombstones (otherwise they'd be re-uploaded as duplicate notes on the next sync). Renaming one to a normal name promotes it to a synced note. **Propagation:** sync-time reconciliation clears a copy (and its index entry) when the pulled row's `version_id` moves past the entry's `row_version_id` (resolved/superseded on another device) or the row is tombstoned — resolutions don't leave stale copies on other devices. Sibling-overwrite detection uses random `version_id`/`parent_version_id` lineage tokens (never content hashes — zero-knowledge safe); see migration 004.
  - Deletes: tombstones (`deleted_at`) rather than hard deletes, so deletions propagate.
  - Attachments/binary: store as separate encrypted blobs (chunking optional for large files).

## Suggested DB schema (via PostgREST, created by user/admin)

```sql
create table notes (
  id          uuid primary key default gen_random_uuid(), -- stable note id; paths never stored server-side
  content     text not null,                              -- base64 ciphertext blob
  iv          text not null,                              -- nonce (base64)
  device_id   text not null,
  rev         bigint not null default 1,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz
);
```

- Access controlled by PostgREST role (JWT `role` claim) + grants; server never decrypts.

## Tech stack (suggested)

- TypeScript, Obsidian Plugin API (`obsidian` npm package), esbuild bundler.
- Crypto: WebCrypto API (`crypto.subtle`) for AES-GCM + PBKDF2 (no native deps, works in Obsidian's Electron runtime). JWT signing: `jose` or lightweight custom HMAC-SHA256 via WebCrypto.
- No external network deps beyond `fetch` (Obsidian `requestUrl` API recommended for CORS safety).

## Decisions (settled)

1. **Secret persistence**: passphrase, JWT secret, and custom headers are stored in **Obsidian SecretStorage** (keychain; `app.secretStorage`, API 1.11.4, encrypted at rest from 1.11.5 — hence `minAppVersion: 1.11.5`). `data.json` keeps only non-sensitive config (URL, schema, role, interval, excludes, KDF salt, verifier ciphertext, deviceId) plus the secret **names**. Legacy plaintext secrets in `data.json` are migrated to the keychain on first load.
   - **SecretComponent is a selector, not a text input**: its `onChange` yields the secret's *name*, which is what settings must store; values are fetched via `getSecret(name)`. (Storing the onChange value directly as a secret value was a real bug — it wrote the ID as the value.)
   - **Keychain secrets are per-vault** (per Obsidian docs): each vault needs its own secret entries.
2. **Note identity**: stable UUID per note (`id uuid primary key`). **Paths are encrypted, not stored in plaintext**: each row has a `path_enc` column holding the vault path encrypted with the same AES key (JSON blob of ciphertext+IV). The server never sees plaintext paths (zero-knowledge preserved); anyone holding the passphrase can recover names. This enables **true restore on a fresh install** (original filenames/folders). Legacy rows without `path_enc` fall back to `synced/<uuid>.md` on new devices, and existing rows are backfilled automatically on the next sync from a device that has the mapping. Renames propagate via `path_enc` (local state tracks `serverPath`; content-hash renames still preserve the UUID). Migration: `sql/002_add_path_enc.sql`.
3. **Sync trigger**: event-driven (`vault.on('modify'/'create'/'delete'/'rename')`) with a **10s trailing debounce** + periodic reconciliation (default every 5 min). The event handler **ignores excluded paths** — the plugin's own config-folder writes (state file, merge sidecars/index) must never self-trigger a sync. Background syncs notify **only when something changed or failed** (no-op reconciles are a status-bar update); manual "Sync now" always reports.
4. **Attachments**: out of scope for v1 (later).
5. **JWT algorithm**: HS256 symmetric with the PostgREST `jwt-secret` string (decided; no Ed25519).
6. **Metadata**: content encrypted (entire file incl. YAML frontmatter); `updated_at`/`deleted_at`/`device_id` plaintext in DB; **paths never leave the device**. Default excludes: `.obsidian/`, `.trash/` (user-configurable globs).
7. **Multi-device**: all devices sync to the same DB; LWW + conflict copies.
8. **Platform**: Phase 1 = desktop (macOS); Phase 2 = iOS (Obsidian mobile/Capacitor).
9. **Connection settings**: URL, schema (sent as `Accept-Profile`/`Content-Profile` headers on bare `/notes` paths — no URL path prefix; empty = default schema), JWT secret + role only — the plugin always generates HS256 tokens itself (no pasted-token mode). Custom HTTP headers are edited as key/value rows in the settings UI.

## Conventions

- Keep all crypto in one isolated module (`src/crypto.ts`) with unit tests.
- All PostgREST access behind a single `src/api.ts` client (base URL, JWT, custom headers).
- Never log plaintext note content, passphrases, or keys.
- **Lint before every release:** `npm run lint` (eslint + `eslint-plugin-obsidianmd` —
  the same rule set the Community directory's automated review runs) must be
  **error-free**. Warnings are accepted only with an inline justification
  (e.g. APIs newer than `minAppVersion`). UI styling lives in `styles.css`
  (Obsidian auto-loads it; the release must ship it) — never inject `<style>`
  elements or assign `element.style.*`.

## Security notes (audited)

- No code path logs note content, keys, passphrases, or JWTs. `console.error` carries only file paths and error messages; notices carry counts/summaries.
- `PostgrestError` messages may include the server's error message (PostgREST does not echo note content, but avoid verbose server `db-plan`/detail settings that could reflect request values).
- Secrets live in Obsidian's keychain (SecretStorage), encrypted at rest — **not** in `data.json`. `data.json` holds only: URL, schema, role, interval, excludes, KDF salt, verifier ciphertext, deviceId. None of these are usable without the passphrase.
- Keys are non-extractable CryptoKeys; nothing key-like is persisted.
- Re-encrypt flow: KDF salt is stable across passphrase changes, so the old key can be re-derived from (old passphrase, same salt); a modal asks for the old passphrase, never stored.
- **The KDF salt is shared via `sync_meta` and every ciphertext depends on it — no settings action may wipe or regenerate it.** "Clear passphrase" invalidates only the secret + verifier; a missing salt is adopted from the server on the next sync (`runSync` is the only writer of `kdfSalt`: adopt-server-salt or fresh-install generate). Recovery from a diverged local salt: settings → "Reset encryption salt" (confirmed; keeps sync state, which is key-independent) → next sync adopts the server salt. Found via iOS device testing (Aug 2026): the old Clear button wiped the salt and `refreshVerifier` generated a new one, silently re-keying the device.
- Residual risk: an attacker with the unlocked user session / Obsidian process can read keychain secrets via the API (same trust model as any plugin secret storage).

## Sync safety rails (production)

- **Watermark integrity:** `updated_at` watermark only advances when *every* pulled row decrypted/applied cleanly. A single failed row freezes the watermark so the row is retried next sync (re-pull is idempotent). Prevents silent "sync did nothing" after a partial failure.
- **Mass-push guard:** if a device starts the sync with **empty state** and would push ≥ `MASS_PUSH_THRESHOLD` (25) files as *new* notes while the server already holds rows (`count() > 0`), a confirm modal shows the counts and requires explicit approval. This is the guard against the duplicate-note storm caused by deleting `sync-state.json` while the vault still has files. Cancellation sets `report.cancelled` and skips the push phase. A genuinely empty server (first-time setup) never triggers it.
- **State backup rotation:** every `StateStore.save()` copies the previous state to `sync-state.json.bak` before overwriting; `load()` falls back to the backup if the main file is missing/corrupt, instead of cold-starting (which would re-push everything as new). To force a true cold start, delete **both** `sync-state.json` and `sync-state.json.bak`.
- **Restore binding (pull-driven restore):** a device that starts a sync with empty state re-binds untracked local files to pulled rows when the row's decrypted `path_enc` AND content hash both match. The row keeps its identity/UUID, the local file keeps its path, the redundant `synced/<uuid>.md` copy is removed, and nothing is pushed. Differing content is NOT bound (falls through to a normal push — the guard still backstops mass cases). This makes `sync-state.json` loss self-healing instead of a duplicate storm.
- **Orphan-row prune:** "Prune unknown server rows" hard-deletes rows the device's state doesn't know (with preview counts, a confirm modal, and a 60s recency grace so in-flight rows from other devices are skipped). Destructive by design — run only when you know no other device holds unsynced copies.
- **`vault_id`:** not implemented — the shared `kdf_salt` (one per schema) already establishes one-schema-one-vault, so a separate vault identifier would be redundant. Revisit only if multiple vaults per schema ever become a requirement (which would also need per-vault salts).
- **Transport contract:** `count()` (used by the mass-push guard) depends on the `Content-Range` *response header*, and the `requestUrl` adapter must forward response headers (`headers: res.headers`). Any future transport change must preserve headers, and `count()` returns `-1` (unknown → guard confirms) rather than `0` when the header is missing. Lesson learned: unit tests with an in-memory API once masked a transport that dropped headers — integration-test anything that depends on response metadata.
## Conflict merging (Phase 8.5)

Modules: `src/merge.ts` (line-based diff3 via `node-diff3` — pure JS, zero deps,
bundle-safe for iOS), `src/merge-bases.ts` (`BaseStore`: per-note JSON sidecars
`<plugin>/merge-bases/<uuid>.json` holding the last-synced version's content —
the merge base candidate), `src/conflicts.ts` (`ConflictIndex`:
`<plugin>/merge-conflicts.json`, one entry per conflict copy),
`src/merge-conflicts.ts` (scan/pair/auto-merge/resolve — no Obsidian runtime
imports, fully unit-tested), `src/merge-modal.ts` (the keep-left/keep-right
Modal). Sync engine writes sidecars on every version change and index entries
at both conflict paths; deletes sidecars on tombstone/remote-delete.

Invariants:

- **The base content is snapshotted into the conflict entry (`base_content`) at
  conflict time.** Our own push later in the same sync overwrites the sidecar,
  and resolution happens after that — the base must travel with the entry.
  `base_version_id`/`base_content` are set only when the incoming edit
  verifiably branched from our current version (exact base); sibling overwrites
  and diverged parents get `null` → pick-a-side only.
- **Never guessed:** auto-merge runs only with a verifiable exact base, and
  `node-diff3` treats overlapping AND adjacent hunks (no unchanged separator
  line) as conflicts → those fall through to the pick-a-side Modal. A merge is
  never partially applied.
- **Lineage re-parenting on resolution:** every resolution sets
  `state.versionId = row_version_id` (the server version at conflict time) and
  `contentHash = hash(row content)` — so the next sync pushes the kept/merged
  content iff it differs from the server, parented off the server version:
  other devices see a fast-forward, not a new sibling conflict.
- **Zero-knowledge untouched:** sidecars and the index live in the plugin
  folder (never synced, never uploaded); plaintext note content stays inside
  the vault's own trust domain. Lineage tokens remain random UUIDs, never
  content hashes.
- **Merge operation holds `this.syncing`** (including while the Modal is open)
  so its state load/save can't race a background sync; a sync flushes after
  resolution.
- Legacy conflict copies (created before this feature) have no index entry:
  best-effort labels, pick-a-side only, no lineage re-parenting (next sync
  reconciles).
