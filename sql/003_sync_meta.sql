-- 003_sync_meta.sql — shared vault metadata (KDF salt).
-- Required for multi-device key agreement: every device derives its AES key
-- from (passphrase, salt); the salt must be identical everywhere, so it lives
-- in the DB (the salt is NOT secret — it is not the key).
-- Run as a database admin/superuser. Replace "your_schema" / "your_role".

create table if not exists "your_schema".sync_meta (
  key   text primary key,
  value text not null
);

-- grant select, insert, update on "your_schema".sync_meta to "your_role";

-- Reload PostgREST's schema cache afterwards:
-- NOTIFY pgrst, 'reload schema';