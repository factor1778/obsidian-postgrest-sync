// Setup SQL template for the notes table.
// Schema and role come from plugin settings; identifiers are always
// double-quoted so dashes/dots/upper-case in names work (e.g. "my-schema",
// "obsidian-mbazaraa"). Mirrors sql/001_init.sql + sql/004 (kept in sync).

/** Quote a SQL identifier (escape embedded double quotes by doubling). */
function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

const SETUP_SQL_TEMPLATE = `-- PostgREST Sync — setup
-- Run as a database admin/superuser (psql), e.g.:
--   psql -h host -U admin -d yourdb -f setup.sql

create extension if not exists pgcrypto;

create table if not exists __SCHEMA__.notes (
  id          uuid primary key default gen_random_uuid(), -- stable note id
  content     text not null,                              -- base64 ciphertext blob (AES-256-GCM)
  iv          text not null,                              -- nonce, base64
  path_enc    text,                                       -- encrypted vault path (JSON blob); server never sees plaintext
  device_id   text not null,
  rev         bigint not null default 1,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  version_id  text,                                       -- random per-version id (lineage; never a content hash)
  parent_version_id text                                 -- version_id this edit was based on (sibling-overwrite detection)
);

-- Keep updated_at fresh on every update (plugin also sends it explicitly; safety net).
create or replace function __SCHEMA__.touch_notes_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists notes_touch_updated_at on __SCHEMA__.notes;
create trigger notes_touch_updated_at
  before update on __SCHEMA__.notes
  for each row execute function __SCHEMA__.touch_notes_updated_at();

-- Index for "pull changes since watermark" queries.
create index if not exists notes_updated_at_idx on __SCHEMA__.notes (updated_at);

-- Shared vault metadata (KDF salt for multi-device key agreement; not secret).
create table if not exists __SCHEMA__.sync_meta (
  key   text primary key,
  value text not null
);

-- Grant access to the role from your plugin settings (JWT "role" claim).
-- The role must also be a member of the PostgREST authenticator role.
__GRANTS__
-- After running, reload PostgREST's schema cache so it sees the new table:
--   NOTIFY pgrst, 'reload schema';  (run in psql, or restart PostgREST)
`;

function grantBlock(role: string): string {
  if (!role.trim()) {
    return `-- TODO: set your JWT role in plugin settings, then grant, e.g.:
-- grant usage on schema __SCHEMA__ to your_role;
-- grant select, insert, update, delete on __SCHEMA__.notes to your_role;
-- grant select, insert, update on __SCHEMA__.sync_meta to your_role;
-- grant your_role to authenticator;`;
  }
  const r = quoteIdent(role.trim());
  return `grant usage on schema __SCHEMA__ to ${r};
grant select, insert, update, delete on __SCHEMA__.notes to ${r};
grant select, insert, update on __SCHEMA__.sync_meta to ${r};
-- if not already a member of the authenticator role:
-- grant ${r} to authenticator;`;
}

/** Build the setup SQL for a given schema + role (from settings). */
export function buildSetupSql(schema: string, role: string): string {
  const s = quoteIdent(schema.trim() || "public");
  // Replace __GRANTS__ first: its no-role fallback also contains __SCHEMA__.
  return SETUP_SQL_TEMPLATE.replace("__GRANTS__", grantBlock(role)).replaceAll(
    "__SCHEMA__",
    s,
  );
}