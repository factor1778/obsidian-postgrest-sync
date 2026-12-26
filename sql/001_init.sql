-- 001_init.sql — PostgREST Sync schema (reference copy)
-- The plugin's "Copy setup SQL" button generates this for YOUR schema + role
-- (with identifiers quoted). Run as a database admin/superuser.
-- Replace "your_schema" and "your_role" below, or use the plugin-generated version.

create extension if not exists pgcrypto;

create table if not exists "your_schema".notes (
  id          uuid primary key default gen_random_uuid(), -- stable note id
  content     text not null,                              -- base64 ciphertext blob (AES-256-GCM)
  iv          text not null,                              -- nonce, base64
  path_enc    text,                                       -- encrypted vault path (JSON blob); server never sees plaintext
  device_id   text not null,
  rev         bigint not null default 1,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz
);

-- Keep updated_at fresh on every update (plugin also sends it explicitly; safety net).
create or replace function "your_schema".touch_notes_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists notes_touch_updated_at on "your_schema".notes;
create trigger notes_touch_updated_at
  before update on "your_schema".notes
  for each row execute function "your_schema".touch_notes_updated_at();

-- Index for "pull changes since watermark" queries.
create index if not exists notes_updated_at_idx on "your_schema".notes (updated_at);

-- Grant access to the role named in your JWT "role" claim.
-- Identifiers with dashes/dots/upper-case MUST be double-quoted.
-- grant usage on schema "your_schema" to "your_role";
-- grant select, insert, update, delete on "your_schema".notes to "your_role";
-- The role must be a member of the PostgREST authenticator role:
-- grant "your_role" to authenticator;

-- After running, reload PostgREST's schema cache so it sees the new table:
-- NOTIFY pgrst, 'reload schema';