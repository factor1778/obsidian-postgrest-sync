# PostgREST Sync

**Back up and sync your Obsidian vault to your own PostgreSQL database — with
zero-knowledge, end-to-end encryption.**

Your notes are encrypted *on your device* before they leave it. The database
only ever stores ciphertext — not your note content, not your note titles or
folder paths, not your passphrase. You bring your own database and your own
encryption key; there is no company in the middle, no telemetry, and no
account.

```
┌─────────────────────────────┐          ┌──────────────────────────────┐
│  Your device (Obsidian)     │          │  Your server (zero-knowledge)│
│                             │          │                              │
│  note.md ──► encrypt ──┐    │  HTTPS   │  ┌────────────────────────┐  │
│  (AES-256-GCM, your    ├────┼─────────►┼─►│ notes                  │  │
│   passphrase-derived   │    │  + JWT   │  │ ciphertext · iv ·      │  │
│   key)                 │    │          │  │ path_enc · rev · ts    │  │
│  path ──► encrypt ─────┘    │          │  └────────────────────────┘  │
│  passphrase → OS keychain   │          │  ┌────────────────────────┐  │
│  JWT minted locally (HS256) │          │  │ sync_meta (KDF salt)   │  │
│                             │          │  └────────────────────────┘  │
└─────────────────────────────┘          └──────────────────────────────┘
```

**Status:** Phases 0–8 complete — desktop (macOS) in production use and iOS
verified on a real iPhone (127/127 tests). Windows/Linux should work (untested).
Roadmap: **Phase 8.5** conflict merge mechanism (planned), **Phase 9** community
store release. See `TODO.md`.

---

## Features

- 🔒 **Zero-knowledge encryption** — AES-256-GCM per note (random IV), PBKDF2-HMAC-SHA256
  with 310,000 iterations (OWASP 2023) key derivation, whole-file encryption
  including YAML frontmatter
- 🗂️ **Restore with original filenames** — paths are encrypted too (`path_enc`);
  a fresh device syncs and gets every note back at its original path/folder
- 🔄 **Multi-device sync** — watermark-based pull, last-writer-wins merge,
  conflict copies with sibling-overwrite detection (version lineage — the
  losing version is kept on its own device, never silently lost), rename
  detection (UUID preserved), delete propagation via tombstones
- 🧩 **Conflict auto-merge** — the "Merge conflicts" command pairs conflict
  copies with their base notes and 3-way merges them automatically when a
  verifiable common base exists; overlapping edits are never guessed — they
  get an explicit keep-left/keep-right choice with per-side origin + timestamp.
  Resolutions propagate: stale conflict copies are cleared automatically on
  every device once the server version moves past the conflict
- ⚡ **Live sync** — immediate on vault changes (bursts coalesce into one
  trailing sync), catch-up on mobile foreground resume, periodic reconciliation
  (default 5 min, configurable); manual sync anytime — command, settings, or
  the left-ribbon icon
- 🛡️ **Production safety rails** — mass-push confirmation guard, state backup
  rotation, restore binding (state loss self-heals), orphan-row prune,
  watermark integrity (failed pulls retry, never skip)
- 🔑 **Secrets in the OS keychain** — passphrase, JWT secret, and custom
  headers live in Obsidian's SecretStorage, encrypted at rest; `data.json`
  holds only non-secret config
- 🎫 **Self-minting JWTs** — the plugin signs its own HS256 tokens from your
  `jwt-secret` (role + exp claims, auto re-signed before expiry); no pasted
  tokens to babysit
- 🌐 **Proxy-friendly** — arbitrary custom headers per request (e.g. Cloudflare
  Zero Trust service tokens); works behind any reverse proxy or Zero Trust
  tunnel
- 🧰 **Recovery tooling** — force re-push/re-encrypt, passphrase change with
  re-encryption, orphan cleanup, full runbook below

---

## Requirements

| Component | Version |
|---|---|
| Obsidian (desktop) | **1.11.5+** (SecretStorage requirement) |
| PostgreSQL | 14+ (any hosting: self-hosted, VPS, RDS, Neon…) |
| PostgREST | **v16** exposed on your schema |

---

## Server setup

### 1. Run Postgres + PostgREST (Docker example)

```yaml
# docker-compose.yml
services:
  db:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_DB: vault
      POSTGRES_PASSWORD: ${DB_PASSWORD}
    volumes:
      - pgdata:/var/lib/postgresql/data

  postgrest:
    image: postgrest/postgrest:v16
    restart: unless-stopped
    ports:
      - "127.0.0.1:3000:3000"   # bind locally; terminate TLS in front (see §4)
    environment:
      PGRST_DB_URI: "postgres://postgres:${DB_PASSWORD}@db:5432/vault"
      PGRST_DB_SCHEMAS: "obsidian"        # schema the plugin syncs into
      PGRST_DB_ANON_ROLE: "anon"          # unauthenticated role — keep it powerless
      PGRST_JWT_SECRET: "${JWT_SECRET}"   # long random string; goes into the plugin too

volumes:
  pgdata:
```

Key settings:

| Setting | Meaning |
|---|---|
| `PGRST_DB_SCHEMAS` | Schemas PostgREST exposes. The plugin sends `Accept-Profile`/`Content-Profile` headers matching its schema setting. |
| `PGRST_DB_ANON_ROLE` | Role used for requests **without** a valid JWT. Give it no grants → anonymous access is denied (what we want). |
| `PGRST_JWT_SECRET` | HMAC secret PostgREST uses to verify the plugin's HS256 tokens. The `role` claim in the token selects a Postgres role via `SET ROLE` (membership required, below). |

### 2. Create the database objects (run as a database admin)

```sql
-- Schema + roles
create schema if not exists "obsidian";

-- authenticator: the role PostgREST connects as; it impersonates JWT roles.
create role authenticator noinherit login password 'change-me';

-- The role named in the plugin's JWT "role" claim.
-- (Identifiers with dashes/dots/uppercase MUST be double-quoted.)
create role "obsidian-sync" login password 'change-me';
grant "obsidian-sync" to authenticator;

-- anon: exists for PGRST_DB_ANON_ROLE, holds nothing.
create role anon nologin;
```

Then the tables — the plugin's **Settings → "Copy setup SQL"** button generates
all of this for *your* schema/role with correct quoting. Manually, in order:

1. **`sql/001_init.sql`** — `notes` table:
   ```sql
   id uuid pk · content text (ciphertext) · iv text · path_enc text
   device_id text · rev bigint · updated_at timestamptz · deleted_at timestamptz
   ```
   plus an `updated_at` trigger and a pull index.
2. **`sql/002_add_path_enc.sql`** — encrypted path column (restore-with-names).
3. **`sql/003_sync_meta.sql`** — `sync_meta` table holding the shared KDF salt
   (a salt is *not* secret — it makes the key derivation per-vault and lets
   devices agree on the encryption key).
4. **`sql/004_add_version_lineage.sql`** — `version_id` / `parent_version_id`
   columns (random UUID lineage tokens — never content hashes). Lets a device
   tell a fast-forward (remote edit built on my version) from a sibling
   overwrite (remote edit replaced my version from an older base) and keep the
   overwritten version as a local conflict copy instead of silently losing it.
   **Apply before deploying a plugin build that sends these columns.**

Grants + schema-cache reload (required after **each** migration):

```sql
grant usage on schema "obsidian" to "obsidian-sync";
grant select, insert, update, delete on "obsidian".notes to "obsidian-sync";
grant select, insert, update on "obsidian".sync_meta to "obsidian-sync";

NOTIFY pgrst, 'reload schema';   -- without this, PostgREST 404s on new objects
```

### 3. What the server sees (and never sees)

| Column / table | Content |
|---|---|
| `notes.content` | base64 AES-256-GCM ciphertext of the whole file |
| `notes.iv` | random per-note nonce (base64) |
| `notes.path_enc` | the vault path, **encrypted** with the same key |
| `notes.device_id`, `rev`, `updated_at`, `deleted_at` | plaintext metadata (needed for LWW/tombstones) |
| `sync_meta` | the KDF salt (public by design — the passphrase remains the secret) |
| **Never stored** | plaintext note content, plaintext paths/titles, filenames, passphrase, keys, JWTs |

### 4. TLS & access control (recommended)

PostgREST should never face the internet directly:

- Put it behind **nginx/Caddy/Traefik** with TLS, or
- Front it with **Cloudflare Zero Trust** (self-hosted app + service tokens) —
  the plugin sends your `CF-Access-Client-Id` / `CF-Access-Client-Secret`
  (or any headers you configure) on every request
- Keep `PGRST_DB_ANON_ROLE` powerless so even a leaked URL without a valid JWT
  gets nothing (and without the JWT secret, nobody can mint tokens — and
  without the passphrase, nobody can read the ciphertext anyway)

---

## Install the plugin

1. Download `main.js` + `manifest.json` (releases) into
   `<vault>/.obsidian/plugins/postgrest-sync/`
2. Obsidian → **Settings → Community plugins → Enable plugin** → *PostgREST Sync*
3. Reload Obsidian if prompted

> Works on desktop **and mobile** — iOS verified on a real device (see the
> Mobile / iOS section below).

---

## Mobile / iOS

Verified on a real iPhone (Aug 2026): keychain secrets, WebCrypto PBKDF2
(~1 s on device), `requestUrl` over a publicly trusted TLS cert, foreground
resume sync, cold-start sync, force-quit resilience, delete and conflict
propagation.

**How syncing behaves on mobile:** iOS suspends backgrounded apps — there is
no background execution. The plugin syncs while the app is open (immediately
on vault changes), on launch, and ~10 s after returning to the foreground
(catch-up for changes made elsewhere while suspended).

**Installing on iOS:** the Files app doesn't show `.obsidian`, so either
(a) let your vault sync carry the plugin folder (Obsidian Sync / iCloud sync
`.obsidian` even though Files hides it), or (b) use a file manager that shows
hidden folders (e.g. ES File Explorer, Textastic) — zip the plugin folder and
unzip it inside `.obsidian/plugins/`. Then enable the plugin in Obsidian's
settings. The phone's vault can start empty: the first sync restores every
note at its original path.

**Multiple vaults on one device:** on some older mobile versions (< 1.16.2)
SecretStorage is device-wide rather than vault-scoped — two vaults using the
same secret *name* would overwrite each other. Use distinct secret names per
vault, or run Obsidian ≥ 1.16.2 ("Vault-specific Keychain" fix).

---

## Configure the plugin

Open **Settings → PostgREST Sync**:

| Setting | What to enter |
|---|---|
| **Base URL** | e.g. `https://postgrest.example.com` (or `http://host:3000` on a LAN) |
| **Schema** | `obsidian` — must match `PGRST_DB_SCHEMAS` / the migration schema |
| **JWT role** | `obsidian-sync` — the role granted to `authenticator` |
| **JWT secret** | The exact `PGRST_JWT_SECRET` string (stored in the OS keychain) |
| **Passphrase** | Your encryption key — **pick a strong one and never lose it**. Stored in the OS keychain. |
| **Custom headers** | Optional key/value rows (Zero Trust tokens, etc.), keychain-stored |
| **Reconciliation interval** | Periodic sync cadence (default 5 min) |
| **Live sync** | Toggle event-driven + periodic sync off for manual-only mode |
| **Excluded paths** | Default: `.obsidian/`, `.trash/` |

Use the **Test connection** button to verify URL/schema/role/JWT before any
sync, and **Passphrase status → Check** to validate the passphrase.

### First sync

Enter the passphrase → the plugin derives the key, generates a random KDF
salt, publishes it to `sync_meta`, and uploads every `.md` file (encrypted).
Watch the status bar; the notice summarizes `↑pushed ↓pulled ⚠conflicts 🗑deleted`.

### Adding another device

1. Install the plugin in the other device's vault
2. Enter the **same** URL, schema, role, and JWT secret
3. Enter the **same passphrase**
4. **Sync now** → the device adopts the server salt, pulls everything, and
   restores every note at its **original filename and folder**

---

## Commands (`Cmd/Ctrl+P`)

| Command | What it does |
|---|---|
| **Sync now** | Pull server changes, then push local changes |
| **Force push all notes** | Re-encrypt + re-upload everything with the current key — repairs rows encrypted under a stale key; also publishes/validates the shared salt |
| **Re-encrypt all notes** | After a passphrase change: asks for the old passphrase in a modal (never stored), decrypts, re-encrypts everything |
| **Prune unknown server rows** | Hard-deletes rows this device's state doesn't know (orphan cleanup) — preview + confirm modal, 60s recency grace |
| **Merge conflicts** | Pairs `X (conflict-….md)` copies with their base notes; auto-merges clean 3-way merges, asks keep-left/keep-right/skip for the rest (side origin + timestamp shown) |

The left-ribbon icon triggers the same manual sync — it spins while a sync is
running and turns to an alert on error.

---

## Sync model

- **Identity** — stable UUID per note. Paths never leave the device in
  plaintext; renames are local-only (content-hash matched, UUID preserved).
- **Pull** — `updated_at > watermark`, ordered; last-writer-wins merge;
  conflicting edits produce `note (conflict-<device>.md)` copies; deletes are
  tombstones (`deleted_at`) that propagate both ways.
- **Push** — content-hash change detection; only modified/new files upload
  (`rev + 1`). Idempotent — interrupted syncs simply re-run.
- **Restore binding** — a device with no local state re-binds identical local
  files to existing server rows (decrypted path + content hash match) instead
  of duplicating them. **Losing `sync-state.json` is self-healing.**
- **Conflict merging** — at conflict time the device snapshots the common-base
  content (when both edits verifiably branched from the same version) into a
  local, never-synced conflict index. "Merge conflicts" 3-way merges from that
  base where clean; overlapping hunks are never guessed — you pick a side
  explicitly. Resolved notes push as normal revisions, re-parented so other
  devices see a fast-forward instead of a new conflict. **Resolutions also
  propagate automatically:** on the next sync, each device clears conflict
  copies whose note's server version has moved past the conflict (resolved or
  superseded on another device) or was tombstoned — no stale `conflict-`
  files linger on other devices.

### Safety rails (Phase 7, all verified live)

1. **Watermark integrity** — the watermark only advances when every pulled row
   processed cleanly; failures retry next sync instead of being skipped.
2. **Mass-push guard** — a stateless device pushing ≥25 "new" files while the
   server already holds rows triggers a confirmation modal (prevents
   duplicate-note storms from a state reset). Cancelling keeps the device
   stateless so the guard keeps firing until resolved.
3. **State backup rotation** — `sync-state.json.bak` automatically guards the
   live state file.
4. **Idle no-ops** — nothing changed → nothing written; a deleted state can't
   be resurrected by a background poll.
5. **Prune orphans** — manual, confirmed cleanup for rows no device claims.

---

## Security model

| Concern | How it's handled |
|---|---|
| Content & paths | AES-256-GCM client-side; server stores ciphertext only |
| Key derivation | PBKDF2-HMAC-SHA256, 310k iterations + per-vault random salt → non-extractable `CryptoKey`; nothing key-like is persisted |
| Passphrase / JWT secret / headers | OS keychain via Obsidian SecretStorage (encrypted at rest) |
| `data.json` | Non-secret config only: URL, schema, role, interval, excludes, KDF salt, verifier ciphertext, deviceId |
| Auth | Plugin-minted HS256 JWT (role + iat/exp, re-signed 60s before expiry; 30s clock-skew tolerance server-side) |
| Logging | No code path logs note content, keys, passphrases, or JWTs — console carries paths/error messages only |

**Threat model:** the *database* is zero-knowledge — a leaked DB is useless
ciphertext. The *device* is trusted: anyone with your unlocked Obsidian (or OS
keychain) can read secrets through the platform APIs — the same trust model as
any secrets-storing plugin.

---

## Recovery runbook

| Situation | Fix |
|---|---|
| Lost `sync-state.json` (files intact) | Just sync — restore binding re-binds everything. (`.bak` also auto-recovers.) |
| Duplicate rows in the DB | Delete the duplicate local files → sync (tombstones) → wait ~1 min → **Prune unknown server rows** |
| A note won't decrypt on one device (`OperationError`) | That row was encrypted under a stale key → on a trusted device run **Force push all notes** |
| Passphrase changed | **Re-encrypt all notes** (modal asks the old passphrase) |
| Wiped the DB | `TRUNCATE "obsidian".notes;` → **Force push all notes** from a trusted device (republishes the salt) → other devices re-sync |
| "sync_meta table not reachable" notice | Run migration `003` + `NOTIFY pgrst, 'reload schema';` |
| `PGRST204` "column version_id does not exist" on push | Newer plugin build against a pre-004 schema — run migration `004` + `NOTIFY pgrst, 'reload schema';` |

---

## Troubleshooting

- **404 on `/notes`** — migration not applied, or PostgREST's schema cache not
  reloaded (`NOTIFY pgrst, 'reload schema';`)
- **`PGRST204` "column path_enc does not exist"** — run migration `002`
- **"PostgREST auth failed (HTTP 401/403)"** — JWT secret mismatch, wrong
  role, role not granted to `authenticator`, or heavy clock skew
- **`OperationError` on pull for every note** — wrong passphrase on this
  device (compare with **Passphrase status → Check** on both)
- **Salt mismatch warning** — `sync_meta.kdf_salt` is the source of truth; a
  device holding notes under a different salt needs **Force push all notes**
  from the device that owns them
- **Console `PostgREST Sync errors: [...]`** — per-note failures with paths;
  the watermark freezes so affected rows retry automatically once fixed

---

## FAQ

**What happens if I lose my passphrase?**
The notes are gone — there is no recovery path by design (zero-knowledge).
The DB administrator could hard-delete rows, but cannot decrypt them.

**Can I change the passphrase later?**
Yes — set the new passphrase, then run **Re-encrypt all notes** (the modal
asks for the old one; it's never stored). The KDF salt stays stable.

**Does it work offline?**
Sync fails gracefully with exponential backoff (30s → 30 min cap) and resumes
automatically; nothing is lost — pushes are hash-based and idempotent.

**Can I sync two different vaults?**
One vault per PostgREST schema (the schema holds one shared KDF salt). Use a
second schema for a second vault.

**What about attachments (images, PDFs)?**
Not in v1 — markdown only (`.md` files, exclusions configurable).

**Does anything phone home?**
No. The plugin talks only to the server URL you configure (plus any custom
headers you add, e.g. Zero Trust). No analytics, no telemetry, no license
servers.

**Is the source auditable?**
Yes — TypeScript, no obfuscation, no native dependencies; all crypto isolated
in `src/crypto.ts` with unit tests. A security audit is documented in
`AGENTS.md`.

---

## Roadmap

- **Phase 8 — iOS / Obsidian mobile**: ✅ complete (full device matrix passed,
  including zero battery impact — iOS suspends the app; the plugin does no
  background work) — see `TODO.md`
- **Phase 8.5 — Conflict merge mechanism** (planned): "Merge conflicts"
  command with automatic 3-way merge + interactive resolution — see `TODO.md`
- **Phase 9 — Community store release**: public repo, LICENSE, GitHub release
  assets, `obsidian-releases` submission PR (mobile-capable — iOS verified)

---

## Development

```bash
npm install
npm run build        # typecheck + esbuild → main.js
npx vitest run       # 127/127 tests
```

Layout: `src/main.ts` (plugin + settings UI) · `src/sync.ts` (engine) ·
`src/crypto.ts` (all crypto) · `src/api.ts` (PostgREST client) ·
`src/state.ts` (local state) · `src/settings.ts` · `src/vault-adapter.ts` ·
`sql/` (migrations 001–004). Conventions and audited security notes:
`AGENTS.md`. Phase status and backlog: `TODO.md`.

---

## License

MIT — see `LICENSE`.
